import express, { type Request, type Response } from "express";
import Stripe from "stripe";
import { createServer } from "http";
import { Server } from "socket.io";
import { PrismaClient, SenderType } from "@prisma/client";
import { createClient } from "redis";
import rateLimit from "express-rate-limit";
import cors from "cors";
import { scheduleAI, respondToMention } from "./services/aiOrchestrator";
import { evaluateClaim, computeCredibility, SCORE_WEIGHTS } from "./services/claimEvaluator";
import { summarizeConversation } from "./services/summarizer";
import { coachMatch } from "./services/coach";
import { containsSlur } from "./services/contentFilter";
import { respondAsBot, BOT_IDS, BOT_TIER, judgeMatch, scoreMatch, isBuiltinBot, JudgeUnavailableError, firstJsonObject, CUSTOM_NAME_MAX, CUSTOM_PERSONA_MAX } from "./services/debateBot";
import { randomUUID } from "crypto";
import { publicAuthor } from "./services/publicUser";
import { computeMedals, type MedalStats } from "./services/medals";
import { TOPIC_CATALOG, isCategoryId, categoryLabel } from "./services/topics";
import { getDeck, beliefCount, recordBelief, seedFromCatalog, type Stance } from "./services/propositions";
import { transcriptText } from "./services/transcript";
import { AGREEMENTS_VERSION } from "./services/legal";
// The lesson and puzzle catalogues, from the client that renders them — plain
// data modules with no imports, so completions can be checked against them.
import { findLesson } from "./client/app/learn/content";
import { getPuzzleById } from "./client/app/learn/puzzles/content";
import { verifySessionToken, bearerToken, assertAuthConfigured, type Actor } from "./services/auth";
import bcrypt from "bcryptjs";

const CLIENT_ORIGIN = process.env.CLIENT_URL ?? "http://localhost:3000";
const ALLOWED_ORIGINS = [
  CLIENT_ORIGIN,
  "http://localhost:3000",
  "https://ai-messaging-platform-7wpu.space",
  "https://ai-messaging-platform-7wpu.vercel.app",
];

const app = express();
app.set("trust proxy", 1);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
}));
// Stripe's webhook needs the RAW request body for signature verification, so it is
// registered before the JSON body parser (and before the write-limiter, since
// Stripe retries and must not be throttled).
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), stripeWebhookHandler);
app.use(express.json());
// General limit — generous enough for rapid room navigation (each page load = ~6 GET requests)
app.use(rateLimit({ windowMs: 60_000, max: 600, standardHeaders: true, legacyHeaders: false }));
// Tighter limit for write operations (POST/PATCH/DELETE)
const writeLimiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false });
app.use((req, _res, next) => { if (req.method !== "GET") return writeLimiter(req, _res, next); next(); });

// Per-USER limiters for specific expensive/abusable routes, layered on top of the
// global backstops above. Keyed by the verified caller id (these routes are all
// behind the /api auth guard, so req.actor is set by the time they run); IP is only
// a defensive fallback. `validate: false` since we supply our own key.
const byUser = (req: Request): string => (req.actor?.id ?? req.ip ?? "anon");
const mkLimiter = (windowMs: number, max: number, msg: string) =>
  rateLimit({ windowMs, max, keyGenerator: byUser, validate: false, standardHeaders: true, legacyHeaders: false, message: { error: msg } });
const aiRouteLimiter = mkLimiter(60_000, 12, "You're doing that too fast — wait a moment.");   // paid-AI judge/kick routes
const trendingLimiter = mkLimiter(60_000, 30, "You're refreshing too fast — wait a moment.");  // its own bucket: a cached lobby fetch must not drain match-completion budget
const passwordLimiter = mkLimiter(60_000, 8, "Too many attempts. Wait a minute and try again.");
const createLimiter = mkLimiter(60_000, 12, "You're creating things too fast. Slow down.");
const heavyReadLimiter = mkLimiter(60_000, 60, "Slow down — too many requests.");
const exportLimiter = mkLimiter(15 * 60_000, 5, "Data export is limited to a few times per 15 minutes.");
const friendsLimiter = mkLimiter(60_000, 40, "You're doing that too fast — wait a moment.");   // friend requests/responses

// Open the caller's session token, if they sent one, and hang the result off
// the request. This only ESTABLISHES identity — it doesn't require it, because
// a handful of routes (login, register, public profiles) are legitimately
// anonymous. Routes that need a caller use requireActor.
//
// The token rides in an Authorization header rather than a cookie because the
// client and server are different origins in production (Vercel and Railway),
// where a session cookie set by one is simply never sent to the other.
app.use(async (req, _res, next) => {
  req.actor = await verifySessionToken(bearerToken(req.headers as { authorization?: string }));
  next();
});

// Everything under /api requires a caller.
//
// This is a whitelist rather than a per-route guard because the signed-out
// surface is entirely Next.js — registration, sign-in, password reset and email
// verification are all routes in the client app, and nothing reaches this
// server until you already hold a session. So "authenticated" is the default
// and exceptions are the rare thing, which is the right way round: a route
// added later is protected by forgetting, not by remembering.
//
// This closes anonymous forgery. It does NOT by itself stop a signed-in user
// from naming someone else's id in a body — that's what reading identity via
// actorId() rather than from the request is for. Both halves are required.
const PUBLIC_API = [
  /^\/api\/topics$/,   // the category list; no user data
];
// A deleted account must lose access immediately, not when its token expires.
// Sessions are 30-day JWTs, so without this a user who deleted their account —
// and whose Pro entitlement we just cancelled — keeps full authenticated access,
// Pro included, for up to a month on the token already in their browser.
//
// Cached because this sits in front of every API call and deletions are rare:
// one lookup per user per minute, not one per request. A tombstone is permanent,
// so a positive result is cached forever; only the negative result expires.
const DELETED_TTL_MS = 60_000;
const deletedUsers = new Set<string>();             // confirmed tombstones — permanent
const liveUntil = new Map<string, number>();        // userId -> verified-live expiry
async function isDeletedAccount(userId: string): Promise<boolean> {
  if (deletedUsers.has(userId)) return true;
  if (Date.now() < (liveUntil.get(userId) ?? 0)) return false;
  try {
    const rows = await prisma.$queryRawUnsafe<{ deletedAt: Date | null }[]>(
      `SELECT "deletedAt" FROM "User" WHERE id = $1`, userId,
    );
    // A real tombstone is forever, so it's safe to remember permanently.
    if (rows.length && rows[0].deletedAt) { deletedUsers.add(userId); return true; }
    // No row: block this request, but do NOT remember it. "Missing" is not
    // necessarily permanent — a lookup racing account creation, or a replica that
    // hasn't caught up, would otherwise lock a real user out for the life of the
    // process. Re-checking costs a query only for ids that don't exist.
    if (!rows.length) return true;
    liveUntil.set(userId, Date.now() + DELETED_TTL_MS);
    return false;
  } catch {
    // Fail OPEN on a DB blip: a transient error must not sign everyone out.
    return false;
  }
}

app.use("/api", async (req, res, next) => {
  if (PUBLIC_API.some((r) => r.test(req.baseUrl + req.path))) return next();
  if (!req.actor) return res.status(401).json({ error: "Authentication required" });
  if (await isDeletedAccount(req.actor.id)) {
    return res.status(401).json({ error: "This account has been deleted.", code: "account_deleted" });
  }
  next();
});

// Who the caller is, per their verified session token.
//
// Deliberately ignores req.query.userId and req.body.userId. Those are a claim,
// not evidence, and reading them is how this server ended up with no
// authentication at all. If a route needs to know who is calling, it is this or
// nothing.
function actorId(req: Request): string | null {
  return req.actor?.id ?? null;
}

// Guard for routes that require a signed-in caller. Returns the actor, or
// answers 401 and returns null — call sites bail on null.
function requireActor(req: Request, res: Response): Actor | null {
  if (!req.actor) {
    res.status(401).json({ error: "Authentication required" });
    return null;
  }
  return req.actor;
}

// REST-side room-participation check for PRIVATE rooms: the creator, an admin, or
// someone with a RoomMember row (invited, or auto-joined on create). Public rooms
// are open, so callers gate on `room.isPrivate` before consulting this. Unlike the
// socket path there is no socket.join state to read, so a password-only guest with
// no RoomMember row is treated as a non-member here (fail-closed).
async function restUserInRoom(
  userId: string | null,
  room: { id: string; creatorId?: string | null },
): Promise<boolean> {
  if (!userId) return false;
  if (room.creatorId === userId) return true;
  const [u, member] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { isAdmin: true } }),
    prisma.roomMember.findUnique({ where: { userId_roomId: { userId, roomId: room.id } } }).catch(() => null),
  ]);
  return !!u?.isAdmin || !!member;
}

// May this REST caller read content from the room with this id? DMs: its two
// participants. Private rooms: members (restUserInRoom). Otherwise open. The
// same rule /api/channels/:id/messages applies, for the routes that read the
// same content by another door (a channel's polls and claims, a message's
// image) and had no check at all.
async function restMayReadRoomById(userId: string | null, roomDbId: string): Promise<boolean> {
  const room = await prisma.room.findUnique({
    where: { id: roomDbId },
    select: { id: true, creatorId: true, isPrivate: true, isDM: true, participant1Id: true, participant2Id: true },
  });
  if (!room) return false;
  if (room.isDM) return !!userId && (room.participant1Id === userId || room.participant2Id === userId);
  return !room.isPrivate || await restUserInRoom(userId, room);
}

// Per-room moderators. These live in their own table (RoomModerator) rather than a
// RoomMember role, because public rooms — where most debates happen — have no
// RoomMember row to hang a role off. A moderator wields the room's moderation
// powers (kick, mute, slow mode, room lock, remove any message, structured-debate
// control) but NOT owner-only powers: editing/deleting the room, or appointing and
// removing other moderators. Only the creator and global admins do those.
async function isRoomModerator(userId: string, roomDbId: string): Promise<boolean> {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT 1 FROM "RoomModerator" WHERE "roomId" = $1 AND "userId" = $2 LIMIT 1`, roomDbId, userId,
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch { return false; }
}

// May this user exercise moderation powers here? Creator, global admin, or an
// appointed room moderator. The moderator lookup only runs when the cheap creator/
// admin checks fail, so the common owner path costs no extra query. Pass a known
// isAdmin to skip re-loading it.
async function canModerateRoom(
  userId: string,
  room: { id: string; creatorId?: string | null; name?: string },
  isAdmin?: boolean,
): Promise<boolean> {
  // In a match the recorded creator is one of the debaters (or the bracket's
  // host); being a party to it can't also make you its moderator.
  if (room.name && isMatchRoomName(room.name)) {
    if (isAdmin === undefined) {
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { isAdmin: true } });
      isAdmin = !!u?.isAdmin;
    }
    return isAdmin;
  }
  if (room.creatorId === userId) return true;
  if (isAdmin === undefined) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { isAdmin: true } });
    isAdmin = !!u?.isAdmin;
  }
  if (isAdmin) return true;
  return isRoomModerator(userId, room.id);
}

async function getRoomModeratorIds(roomDbId: string): Promise<string[]> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ userId: string }[]>(
      `SELECT "userId" FROM "RoomModerator" WHERE "roomId" = $1`, roomDbId,
    );
    return rows.map((r) => r.userId);
  } catch { return []; }
}

// Shared content-emission gate for the non-sendMessage paths that also broadcast
// fresh content (editMessage, stakeClaim). Returns true if the action must be
// BLOCKED: a muted user, or a non-moderator while the room is locked, in a
// moderatable room. sendMessage has its own inline copy (with slow mode).
async function moderationBlocksContent(
  roomName: string,
  room: { id: string; creatorId?: string | null; isDM?: boolean | null },
  userId: string,
): Promise<boolean> {
  if (room.isDM || isMatchRoomName(roomName) || roomName.startsWith("arena-")) return false;
  if (isMuted(roomName, userId)) return true;
  const cfg = await getRoomModConfig(roomName);   // hydrates from DB on a cold cache
  if (cfg.isLocked && !(await canModerateRoom(userId, room))) return true;
  return false;
}

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: ALLOWED_ORIGINS, credentials: true },
});

// Socket middleware — establish who is on the other end of this connection.
//
// This used to take `handshake.auth.user` at face value, which only ever
// checked that an identity object had been SENT. Anyone could connect as
// anyone, and every socket event downstream inherited that. Now the client
// sends its session token and the server opens it.
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token as string | undefined;
  const actor = await verifySessionToken(token);
  if (!actor) return next(new Error("Authentication required"));
  (socket as any).user = { id: actor.id, username: actor.username, isAdmin: actor.isAdmin };
  console.log("[Auth] Socket connected:", actor.username);
  next();
});

const prisma = new PrismaClient();

const redis = createClient({ url: process.env.REDIS_URL ?? "redis://localhost:6379" });
redis.on("error", (err) => console.error("[Redis] Client error:", err));
redis.connect().catch(console.error);

// ─── Stripe / Pro entitlement ────────────────────────────────────────────────
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
// Managed Payments (Stripe handles the payment methods + tax) requires this preview
// API version. We pin it per-request on the product/checkout calls that need it,
// rather than on the whole client, so the other Stripe calls keep their default shape.
const STRIPE_PREVIEW_VERSION = "2026-02-25.preview";
const STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID ?? "";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET ?? "";
const BILLING_RETURN_URL = process.env.CLIENT_URL ?? "http://localhost:3000";
const FREE_ARENA_DAILY = 5;   // free-tier Arena matches per day; Pro is unlimited
// Boot diagnostic so "billing switched off" is greppable in the deploy logs.
console.log(`[Stripe] billing ${stripe ? "configured" : "OFF — STRIPE_SECRET_KEY not set in this environment"}; webhook secret ${STRIPE_WEBHOOK_SECRET ? "set" : "MISSING"}`);

// Entitlement is always read FRESH from the DB — never trusted from the client or
// the session JWT, since a Stripe upgrade lands via webhook long after the token
// was minted. (Same principle as the authz gates.)
async function userIsPro(userId: string): Promise<boolean> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ isPro: boolean }[]>(`SELECT "isPro" FROM "User" WHERE id = $1`, userId);
    return !!rows[0]?.isPro;
  } catch { return false; }
}

// Per-user daily Arena counter in Redis (UTC-day bucket, auto-expiring). Enforcement
// RESERVES a slot atomically (INCR, then gate on the returned value) so concurrent
// starts can't slip past a check-then-act race; a failed match creation rolls the
// reservation back. Fails OPEN if Redis is down (returns 0) rather than blocking.
const arenaUsageKey = (userId: string) => `arena:day:${userId}:${new Date().toISOString().slice(0, 10)}`;
async function reserveArenaSlot(userId: string): Promise<number> {
  try { const n = await redis.incr(arenaUsageKey(userId)); if (n === 1) await redis.expire(arenaUsageKey(userId), 172800); return n; }
  catch { return 0; }
}
async function releaseArenaSlot(userId: string): Promise<void> {
  try { await redis.decr(arenaUsageKey(userId)); } catch { /* ignore */ }
}

const WINDOW_KEY = (roomId: string) => `chat:${roomId}:window`;
const WINDOW_SIZE = 6;

function mapMessages(messages: any[]) {
  return messages.map((m) => {
    if (m.deletedAt) return { ...m, user: publicAuthor(m.user), content: "", type: "deleted" };
    let type: string = "human";
    let content = m.content;
    if (m.senderType === "AI") {
      if (m.content.startsWith('{"type":"summary"')) type = "summary";
      else type = "ai_interjection";
    } else if (m.content.startsWith('{"type":"image"')) {
      type = "image";
      try {
        const p = JSON.parse(m.content);
        content = JSON.stringify({ type: "image", src: null, filename: p.filename, messageId: m.id });
      } catch {}
    }
    return { ...m, user: publicAuthor(m.user), content, type };
  });
}

// deletedAt and editedAt are raw columns the Prisma model doesn't declare, so a
// prisma.message.findMany never returns them — mapMessages' `if (m.deletedAt)`
// could never fire, and every soft-deleted message was served back with its
// full original text on every history load, socket or REST. Read them directly.
async function withRawMessageFlags(messages: any[]): Promise<any[]> {
  if (messages.length === 0) return messages;
  try {
    const rows = await prisma.$queryRawUnsafe<{ id: string; deletedAt: Date | null; editedAt: Date | null }[]>(
      `SELECT id, "deletedAt", "editedAt" FROM "Message" WHERE id = ANY($1::text[])`, messages.map((m) => m.id),
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return messages.map((m) => ({ ...m, deletedAt: byId.get(m.id)?.deletedAt ?? null, editedAt: byId.get(m.id)?.editedAt ?? null }));
  } catch {
    return messages;
  }
}

async function isMessageDeleted(messageId: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<{ deletedAt: Date | null }[]>(
    `SELECT "deletedAt" FROM "Message" WHERE id = $1`, messageId,
  ).catch(() => []);
  return !!rows[0]?.deletedAt;
}

async function loadWithReactions(messages: any[]) {
  const mapped = mapMessages(await withRawMessageFlags(messages));
  if (mapped.length === 0) return mapped;
  try {
    const ids = mapped.map((m: any) => m.id);
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT "id","messageId","userId","username","emoji" FROM "Reaction" WHERE "messageId" = ANY($1::text[])`,
      ids
    );
    const byMsg: Record<string, any[]> = {};
    for (const r of rows) {
      if (!byMsg[r.messageId]) byMsg[r.messageId] = [];
      byMsg[r.messageId].push({ id: r.id, userId: r.userId, username: r.username, emoji: r.emoji });
    }
    return mapped.map((m: any) => ({ ...m, reactions: byMsg[m.id] ?? [] }));
  } catch {
    return mapped.map((m: any) => ({ ...m, reactions: [] }));
  }
}

// Presence: roomId → Map<socketId, { userId, username }>
const presence = new Map<string, Map<string, { userId: string; username: string; role?: string }>>();

// Tracks bot rooms where an opening message is already in flight (prevents double-fire on fast reconnects)
const botOpeningPending = new Set<string>();

// Global socket index: userId → Set<socketId> for real-time notification delivery
const userSockets = new Map<string, Set<string>>();

function deliverNotification(userId: string, notif: object) {
  const sids = userSockets.get(userId);
  if (!sids) return;
  for (const sid of sids) io.to(sid).emit("notification", notif);
}

// Nudge a user's open tabs to refetch their friends list / badge after a change.
function emitFriends(userId: string, payload: object = {}) {
  const sids = userSockets.get(userId);
  if (!sids) return;
  for (const sid of sids) io.to(sid).emit("friendsUpdate", payload);
}

// Debate positions: roomId → Map<userId, { userId, username, position }>
const debatePositions = new Map<string, Map<string, { userId: string; username: string; position: string }>>();

// Structured debate turn state. Keyed by ARENA — the channelId of the channel the
// debate is happening in (regular-room messages always carry a channelId). Each
// channel runs its OWN structured debate (own floor, side, turn cycle), so a room
// can have some channels structured and others open at the same time.
interface DebateTurnState {
  mode: "open" | "structured";
  currentSide: string;              // a stance label — "FOR"/"AGAINST" or a room custom stance
  currentSpeakerId: string | null;
  currentSpeakerName: string | null;
  turnNumber: number;
  stances?: string[];               // ordered stance list the turn cycles through
  explicit?: boolean;               // set individually per-channel — ignores room-default changes (persisted)
}
const debateTurns = new Map<string, DebateTurnState>();

// The per-room DEFAULT debate mode (keyed by room name, persisted to redis). It
// seeds a channel's mode the first time the channel is used, and — when a moderator
// changes it — re-applies to the room's channels that have no explicit per-channel
// override. This is what "if the room is structured, every channel starts this way"
// means; individual channels then diverge independently.
const roomDefaultMode = new Map<string, "open" | "structured">();
// Channels a moderator set individually — they ignore later room-default changes.
const channelExplicitMode = new Set<string>();
// arena (channelId) → room name, so a disconnect / stance edit can find every arena
// belonging to a room without a DB round trip.
const arenaRoom = new Map<string, string>();

function openTurn(): DebateTurnState {
  return { mode: "open", currentSide: "FOR", currentSpeakerId: null, currentSpeakerName: null, turnNumber: 0 };
}
function structuredTurn(stances: string[]): DebateTurnState {
  return { mode: "structured", currentSide: stances[0], currentSpeakerId: null, currentSpeakerName: null, turnNumber: 1, stances };
}
function persistTurn(arena: string, turn: DebateTurnState): void {
  redis.set(`debate:turn:ch:${arena}`, JSON.stringify(turn), { EX: 86400 }).catch(() => {});
}
function setArenaTurn(roomName: string, arena: string, turn: DebateTurnState): void {
  debateTurns.set(arena, turn);
  arenaRoom.set(arena, roomName);
  passTurnVotes.delete(arena);
  persistTurn(arena, turn);
}
// The live turn state for an arena, materializing it from the room default the first
// time it's touched. Order: in-memory → persisted per-channel turn (survives restart)
// → room default. A structured turn is stored (it carries live floor state); an unset
// arena under an "open" default is simply open and needs no stored state. Sub-debates
// are never structured — they use FOR/AGAINST positions, not the room's stances, so
// running the room's structured cycle in them makes the floor unclaimable.
async function getArenaTurn(roomName: string, arena: string, isSubDebate = false): Promise<DebateTurnState> {
  if (isSubDebate) return openTurn();
  const existing = debateTurns.get(arena);
  if (existing) return existing;
  // Restore a persisted per-channel turn (e.g. after a server restart) before falling
  // back to the default — so enforcement never resets a mid-debate channel to turn 1.
  try {
    const saved = await redis.get(`debate:turn:ch:${arena}`);
    if (saved) {
      const t = JSON.parse(saved) as DebateTurnState;
      debateTurns.set(arena, t);
      arenaRoom.set(arena, roomName);
      if (t.explicit) channelExplicitMode.add(arena);   // rehydrate the override flag
      return t;
    }
  } catch { /* redis unavailable / bad json */ }
  if (!roomDefaultMode.has(roomName)) {
    try {
      const m = await redis.get(`debate:default:${roomName}`);
      if (m === "structured" || m === "open") roomDefaultMode.set(roomName, m);
    } catch { /* redis unavailable */ }
  }
  if (roomDefaultMode.get(roomName) === "structured") {
    const turn = structuredTurn(await getRoomStances(roomName));
    setArenaTurn(roomName, arena, turn);
    return turn;
  }
  return openTurn();
}

// A room's ordered stance labels (>= 2), for structured-turn cycling. Falls back
// to the classic FOR/AGAINST when the room defines no custom stances.
async function getRoomStances(roomName: string): Promise<string[]> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ stances: string | null }[]>(
      `SELECT "stances" FROM "Room" WHERE name = $1 LIMIT 1`, roomName,
    );
    const parsed = rows[0]?.stances ? JSON.parse(rows[0].stances) : [];
    const clean = Array.isArray(parsed) ? parsed.map((s: any) => String(s).trim()).filter(Boolean) : [];
    return clean.length >= 2 ? clean : ["FOR", "AGAINST"];
  } catch { return ["FOR", "AGAINST"]; }
}

// The next stance to hold the floor, wrapping around the room's stance list.
function nextStance(current: string, stances?: string[]): string {
  const list = (stances && stances.length >= 2) ? stances : ["FOR", "AGAINST"];
  const i = list.indexOf(current);
  return list[(i + 1) % list.length] ?? list[0];
}

// Keep in-progress structured debates in sync when a room's stances are edited
// mid-debate — across every one of the room's channels. If the side holding the
// floor in a channel no longer exists, hand that channel's floor to the first
// stance and clear the speaker so the debate can continue.
function resyncStructuredStances(roomName: string, validStances: string[]): void {
  const list = validStances.length >= 2 ? validStances : ["FOR", "AGAINST"];
  for (const [arena, r] of arenaRoom.entries()) {
    if (r !== roomName) continue;
    const t = debateTurns.get(arena);
    if (t?.mode !== "structured") continue;
    const keep = list.includes(t.currentSide);
    const nt: DebateTurnState = {
      ...t, stances: list,
      currentSide: keep ? t.currentSide : list[0],
      currentSpeakerId: keep ? t.currentSpeakerId : null,
      currentSpeakerName: keep ? t.currentSpeakerName : null,
    };
    debateTurns.set(arena, nt);
    passTurnVotes.delete(arena);
    persistTurn(arena, nt);
    io.to(`channel:${arena}`).emit("debateTurnUpdate", { ...nt, channelId: arena });
  }
}
// Structured debate: which current-side members have voted to pass the turn. A
// turn only passes once a majority of the side's present members agree, so one
// debater can't throw away the side's turn. Cleared whenever the turn advances.
const passTurnVotes = new Map<string, Set<string>>();

// Recently kicked users: roomName → userId → block-expiry timestamp. A kick
// removes their RoomMember (durable) AND blocks re-entry for a short window so the
// boot actually sticks instead of the user rejoining the same second. In memory:
// a stale entry is harmless and losing it on restart is fine.
const roomKicks = new Map<string, Map<string, number>>();
const KICK_BLOCK_MS = 10 * 60 * 1000;
function isKickBlocked(roomName: string, userId: string): boolean {
  const m = roomKicks.get(roomName);
  const exp = m?.get(userId);
  if (exp === undefined) return false;
  if (exp < Date.now()) { m!.delete(userId); return false; }
  return true;
}
// Per-room moderation config (slow mode + lock), cached from the runtime Room
// columns so the hot sendMessage path is a Map read, not a query. Updated in place
// whenever a moderator changes a setting. Keyed by room NAME (as handlers see it).
// In memory, like presence — a stale entry after an unclean restart re-hydrates
// lazily from the DB, and single-instance is the same assumption presence makes.
const roomModConfig = new Map<string, { slowModeSeconds: number; isLocked: boolean }>();
async function getRoomModConfig(roomName: string): Promise<{ slowModeSeconds: number; isLocked: boolean }> {
  const cached = roomModConfig.get(roomName);
  if (cached) return cached;
  let cfg = { slowModeSeconds: 0, isLocked: false };
  try {
    const rows = await prisma.$queryRawUnsafe<{ slowModeSeconds: number | null; isLocked: boolean | null }[]>(
      `SELECT "slowModeSeconds", "isLocked" FROM "Room" WHERE name = $1 LIMIT 1`, roomName,
    );
    cfg = { slowModeSeconds: Number(rows[0]?.slowModeSeconds ?? 0), isLocked: !!rows[0]?.isLocked };
  } catch { /* columns may not exist yet */ }
  roomModConfig.set(roomName, cfg);
  return cfg;
}

// Slow mode: last accepted human send per room+user (`roomName:userId` → ms). Only
// read when a room actually has slow mode on, so the map only grows in slow rooms.
const lastSendAt = new Map<string, number>();

// Temporary mutes: roomName → userId → expiry ms. An expiry of 0 means "until a
// moderator lifts it". In memory, like kicks: losing them on restart is acceptable.
const roomMutes = new Map<string, Map<string, number>>();
function isMuted(roomName: string, userId: string): boolean {
  const m = roomMutes.get(roomName);
  const exp = m?.get(userId);
  if (exp === undefined) return false;
  if (exp !== 0 && exp < Date.now()) { m!.delete(userId); return false; }
  return true;
}
function muteRemainingSec(roomName: string, userId: string): number {
  const exp = roomMutes.get(roomName)?.get(userId);
  if (exp === undefined || exp === 0) return 0;   // 0 = indefinite
  return Math.max(0, Math.ceil((exp - Date.now()) / 1000));
}
// Ids currently muted in a room, pruning any that have lapsed.
function activeMutedIds(roomName: string): string[] {
  const m = roomMutes.get(roomName);
  if (!m) return [];
  const now = Date.now();
  const out: string[] = [];
  for (const [uid, exp] of m.entries()) {
    if (exp !== 0 && exp < now) m.delete(uid);
    else out.push(uid);
  }
  return out;
}

const channelSidebars = new Map<string, string>(); // parentChannelId → sidebar channelId
const channelPositions = new Map<string, Map<string, { userId: string; username: string; position: string }>>();

// The stance map that governs an arena's side checks. A sub-debate channel keeps its
// own positions (channelPositions); a top-level channel shares the room's positions.
// Only sub-debates ever populate channelPositions, so a non-empty channel map is the
// signal to use it; otherwise fall back to the room-level positions.
function arenaPositions(roomName: string, arena: string): Map<string, { userId: string; username: string; position: string }> | undefined {
  const chPos = channelPositions.get(arena);
  if (chPos && chPos.size > 0) return chPos;
  return debatePositions.get(roomName);
}

// Users currently viewing a given arena (channel) — the members of its socket room.
// Pass-vote majorities count only these, not everyone in the room: with several
// channels structured at once, a member viewing channel B can't vote in channel A,
// so counting them in A's denominator would deadlock A's turn.
function channelPresentUserIds(arena: string): Set<string> {
  const users = new Set<string>();
  const sockets = io.sockets.adapter.rooms.get(`channel:${arena}`);
  if (!sockets) return users;
  for (const sid of sockets) {
    const uid = (io.sockets.sockets.get(sid) as any)?.user?.id;
    if (uid) users.add(uid);
  }
  return users;
}

// Participants present IN THIS ARENA sitting on a given side of its structured debate.
function presentSideMembers(roomName: string, arena: string, side: string): string[] {
  const pos = arenaPositions(roomName, arena);
  if (!pos) return [];
  let present = channelPresentUserIds(arena);
  // No channel socket-room members — either a channelId-less (room-level) debate, or
  // an empty channel. Fall back to room presence. Harmless for a truly empty channel:
  // with nobody viewing it there are no votes to count against the denominator anyway.
  if (present.size === 0) {
    present = new Set(Array.from(presence.get(roomName)?.values() ?? []).map(m => m.userId));
  }
  // A fishbowl spectator isn't on a side, whatever position they once held:
  // counting them raised the majority a side needed to pass its own turn.
  const spectators = new Set(Array.from(presence.get(roomName)?.values() ?? [])
    .filter((m: any) => m.role === "SPECTATOR").map(m => m.userId));
  return Array.from(present).filter(uid => !spectators.has(uid) && pos.get(uid)?.position === side);
}

function broadcastPresence(roomId: string) {
  const members = presence.get(roomId);
  const list = members ? Array.from(members.values()) : [];
  io.to(roomId).emit("roomMembers", list);
}

async function getFishbowlRole(userId: string, roomId: string): Promise<string> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ role: string }[]>(
      `SELECT "role" FROM "RoomMember" WHERE "userId" = $1 AND "roomId" = $2`, userId, roomId
    );
    return rows[0]?.role ?? "SPECTATOR";
  // Fail closed. A database hiccup used to seat everyone who asked.
  } catch { return "SPECTATOR"; }
}

// In a fishbowl room, a spectator watches: no messages (sendMessage), and —
// what this gates — no stake in how the debate runs. Spectators could take a
// side, claim the floor (then, unable to speak, hold it until a moderator
// stepped in), vote to pass a side's turn, vote in and create polls including
// "Should this debate be structured?", challenge debaters' claims, and branch
// sub-debates and side chats. Nothing for rooms that aren't fishbowls.
async function isFishbowlSpectator(userId: string, room: { id: string } | null | undefined): Promise<boolean> {
  if (!room) return false;
  const rows = await prisma.$queryRawUnsafe<{ isFishbowl: boolean | null }[]>(
    `SELECT "isFishbowl" FROM "Room" WHERE id = $1`, room.id,
  ).catch(() => [] as { isFishbowl: boolean | null }[]);
  if (!rows[0]?.isFishbowl) return false;
  return (await getFishbowlRole(userId, room.id)) === "SPECTATOR";
}
const SPECTATOR_WATCHES = "You're spectating — request a seat to take part.";

// Seat changes are count-then-write; this serialises them per room so two
// joiners (or two grants) can't both take the last seat. Membership against a
// room's maxMembers uses it too.
const seatLockKey = (roomId: string) => `fishbowl-seats:${roomId}`;

// A room's member limit. Rooms could be created and edited with "Max N
// members", and nothing ever read it back: every join, password entry and
// invite added a member regardless. Members already in, the owner and admins
// are never refused.
async function roomFullFor(
  db: { $queryRawUnsafe: typeof prisma.$queryRawUnsafe },
  userId: string,
  room: { id: string; creatorId: string | null; maxMembers?: number | null },
): Promise<boolean> {
  const max = Number(room.maxMembers ?? 0);
  if (!max || room.creatorId === userId) return false;
  const rows = await db.$queryRawUnsafe<{ member: boolean; n: number; admin: boolean }[]>(
    `SELECT EXISTS (SELECT 1 FROM "RoomMember" WHERE "roomId" = $1 AND "userId" = $2) AS member,
            (SELECT COUNT(*)::int FROM "RoomMember" WHERE "roomId" = $1) AS n,
            COALESCE((SELECT "isAdmin" FROM "User" WHERE id = $2), false) AS admin`, room.id, userId);
  const r = rows[0];
  return !!r && !r.member && !r.admin && Number(r.n) >= max;
}
const ROOM_FULL = "This room is full.";

// Make someone a member — the one way in for /join, /auth and accepted
// invites. Under the room's lock: refuses a newcomer to a full room, and in a
// fishbowl takes a seat only if one is free (spectator otherwise). /auth and
// invites used to upsert a plain member, i.e. a seated PARTICIPANT, so a
// fishbowl's seat count could be skipped by going through either.
// Returns the member's role, or null if the room is full.
async function admitToRoom(
  userId: string,
  room: { id: string; creatorId: string | null; maxMembers?: number | null; isFishbowl?: boolean | null; fishbowlSeats?: number | null },
): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, seatLockKey(room.id));
    if (await roomFullFor(tx, userId, room)) return null;
    let role = "PARTICIPANT";
    if (room.isFishbowl && room.creatorId !== userId) {
      const [{ n }] = await tx.$queryRawUnsafe<{ n: number }[]>(
        `SELECT COUNT(*)::int AS n FROM "RoomMember" WHERE "roomId" = $1 AND "role" = 'PARTICIPANT'`, room.id);
      role = Number(n) < Number(room.fishbowlSeats ?? 4) ? "PARTICIPANT" : "SPECTATOR";
    }
    await tx.$executeRawUnsafe(
      `INSERT INTO "RoomMember" (id, "userId", "roomId", "role") VALUES (gen_random_uuid()::text, $1, $2, $3)
       ON CONFLICT ("userId", "roomId") DO NOTHING`, userId, room.id, role);
    const [row] = await tx.$queryRawUnsafe<{ role: string }[]>(
      `SELECT "role" FROM "RoomMember" WHERE "userId" = $1 AND "roomId" = $2`, userId, room.id);
    return row?.role ?? role;
  });
}

// A seat taken away takes its standing in the debate with it: their side, any
// pass-turn vote, and the floor if they hold it — a spectator holding the floor
// can't speak, so the side's turn would sit there until a moderator forced it.
async function clearDebateStanding(roomName: string, roomDbId: string, userId: string): Promise<void> {
  debatePositions.get(roomName)?.delete(userId);
  const channelIds = (await prisma.channel.findMany({ where: { roomId: roomDbId }, select: { id: true } }).catch(() => [])).map((c) => c.id);
  for (const ch of channelIds) channelPositions.get(ch)?.delete(userId);
  await prisma.$executeRawUnsafe(`DELETE FROM "UserPosition" WHERE "userId" = $1 AND "roomId" = $2`, userId, roomDbId).catch(() => {});
  if (channelIds.length) {
    await prisma.$executeRawUnsafe(`DELETE FROM "ChannelPosition" WHERE "userId" = $1 AND "channelId" = ANY($2::text[])`, userId, channelIds).catch(() => {});
  }
  io.to(roomName).emit("positionCleared", { userId, channelIds });

  for (const arena of [roomName, ...channelIds]) {
    passTurnVotes.get(arena)?.delete(userId);
    const turn = debateTurns.get(arena);
    if (turn?.mode === "structured" && turn.currentSpeakerId === userId) {
      const released: DebateTurnState = { ...turn, currentSpeakerId: null, currentSpeakerName: null };
      debateTurns.set(arena, released);
      persistTurn(arena, released);
      io.to(arena === roomName ? roomName : `channel:${arena}`).emit("debateTurnUpdate", { ...released, channelId: arena });
    }
  }
}

function leavePresence(socketId: string, exceptRoomId?: string) {
  for (const [roomId, members] of presence.entries()) {
    if (roomId === exceptRoomId) continue;
    if (members.has(socketId)) {
      const leavingUserId = members.get(socketId)?.userId;
      members.delete(socketId);
      broadcastPresence(roomId);
      // If that was the user's last socket in this room, release any floor they held
      // and drop their pass votes — across EVERY one of the room's channels, since
      // each channel runs its own structured debate. Otherwise a channel's side is
      // stuck behind a ghost speaker who can never be reclaimed or voted past.
      if (leavingUserId && !Array.from(members.values()).some(m => m.userId === leavingUserId)) {
        for (const [arena, r] of arenaRoom.entries()) {
          if (r !== roomId) continue;
          const turn = debateTurns.get(arena);
          if (turn?.mode === "structured" && turn.currentSpeakerId === leavingUserId) {
            const released: DebateTurnState = { ...turn, currentSpeakerId: null, currentSpeakerName: null };
            debateTurns.set(arena, released);
            persistTurn(arena, released);
            io.to(`channel:${arena}`).emit("debateTurnUpdate", { ...released, channelId: arena });
          }
          passTurnVotes.get(arena)?.delete(leavingUserId);
        }
      }
      if (members.size === 0) {
        presence.delete(roomId);
        for (const [arena, r] of arenaRoom.entries()) if (r === roomId) passTurnVotes.delete(arena);
      }
    }
  }
}

// A message too trivial to be a real debate claim — "ok", "lol", "yes", a lone
// emoji. We skip the whole per-message AI chain for these: the auto-stake + claim
// evaluation, and any bot reply. Evaluating them spends a model call to score
// noise, and a bot answering an ack adds nothing. The message is still delivered
// and stored — only the (paid) AI work is skipped.
function isTrivialForAI(content: string): boolean {
  const t = (content ?? "").trim();
  if (!/[\p{L}\p{N}]/u.test(t)) return true;          // punctuation / emoji only
  const words = t.split(/\s+/).filter(Boolean);
  return words.length <= 2 && t.length < 15;          // very short acknowledgements
}

// Bot replies are debounced per room+channel: a burst of quick human messages
// draws ONE reply to the latest instead of one (expensive) reply each. The timer
// always fires, so a lone message is still answered — just after a short pause.
const botReplyTimers = new Map<string, ReturnType<typeof setTimeout>>();
const botReplyLatest = new Map<string, { content: string; channelId: string | null }>();
const BOT_REPLY_DEBOUNCE_MS = 800;

function scheduleBotReply(
  roomDbId: string, roomName: string, botId: string,
  content: string, channelId: string | null,
): void {
  const key = `${roomName}::${channelId ?? ""}`;
  botReplyLatest.set(key, { content, channelId });
  const existing = botReplyTimers.get(key);
  if (existing) clearTimeout(existing);
  botReplyTimers.set(key, setTimeout(() => {
    botReplyTimers.delete(key);
    const latest = botReplyLatest.get(key);
    botReplyLatest.delete(key);
    if (latest) respondAsBot(roomDbId, roomName, botId, latest.content, latest.channelId, io, prisma);
  }, BOT_REPLY_DEBOUNCE_MS));
}

// May this authenticated user act in / read this room? Mirrors joinRoom's entry
// gates so that room-scoped socket handlers (sendMessage, createPoll, votePoll,
// joinChannel, sendInvite) can't be reached for a room the caller was never
// admitted to. Public rooms are open to any signed-in user (joinRoom lets anyone
// join them). DM rooms are limited to their two participants. Private password
// rooms require the creator, an admin, or a socket that already cleared the
// password in joinRoom — which is exactly the sockets that have joined the room
// (socket.join(room.name) only runs after the password check passes).
async function userMayAccessRoom(
  userId: string,
  socketRooms: ReadonlySet<string>,
  room: {
    name: string;
    isDM?: boolean | null;
    participant1Id?: string | null;
    participant2Id?: string | null;
    isPrivate?: boolean | null;
    password?: string | null;
    creatorId?: string | null;
  },
): Promise<boolean> {
  if (room.isDM) {
    return room.participant1Id === userId || room.participant2Id === userId;
  }
  if (room.isPrivate && room.password) {
    if (room.creatorId === userId) return true;
    if (socketRooms.has(room.name)) return true;
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { isAdmin: true } });
    return !!u?.isAdmin;
  }
  return true;
}

// A match room — Rapid, Battle Grounds and team rounds (comp-…) and tournament
// bracket matches (trn-…). Its rules come from the pairing, not from whoever
// the room records as creator: for Battle Grounds that's the challenger, for a
// team match captain A, for a bracket match the tournament host — each a party
// to it. So no "owner" power (kick, structure, stances, edit, delete, lock) may
// be exercised in one except by a site admin.
function isMatchRoomName(name: string): boolean {
  return name.startsWith("comp-") || name.startsWith("trn-");
}

// The channel a payload names, if it belongs to the room the payload names —
// `undefined` when no channel was named, `null` when one was named and it isn't
// that room's.
//
// Room-scoped handlers check permissions (access, moderation, fishbowl role,
// mute/lock, match participation) against the payload's room, then act on the
// payload's channel. Nothing tied the two together, so any signed-in user —
// every one of whom can create a room and moderate it — could pass those checks
// for a room they own and then post into, poll, structure or take the floor in
// ANY room's channel. A channel id that isn't a channel at all (a match room's
// name, say) fell straight through as the "arena" key for turn state.
async function channelInRoom(channelId: string | null | undefined, roomDbId: string): Promise<any | null | undefined> {
  if (!channelId) return undefined;
  const ch = await (prisma as any).channel.findUnique({ where: { id: channelId } }).catch(() => null);
  return ch && ch.roomId === roomDbId ? ch : null;
}

// ── Socket rate limiting ─────────────────────────────────────────────────────
// Socket.IO bypasses express-rate-limit (io is on the raw httpServer), so every
// realtime event was unthrottled — including the paid-AI paths. A per-USER token
// bucket (keyed by verified socketUser.id, so extra sockets/reconnects don't
// multiply the allowance) caps each event class. In memory, like presence: the
// server is single-instance. Buckets replenish over time; an idle sweep prunes them.
interface TokenBucket { tokens: number; last: number; }
const socketBuckets = new Map<string, TokenBucket>();
function bucketAllow(key: string, capacity: number, refillPerSec: number): boolean {
  const now = Date.now();
  let b = socketBuckets.get(key);
  if (!b) { b = { tokens: capacity, last: now }; socketBuckets.set(key, b); }
  b.tokens = Math.min(capacity, b.tokens + ((now - b.last) / 1000) * refillPerSec);
  b.last = now;
  if (b.tokens >= 1) { b.tokens -= 1; return true; }
  return false;
}
// Per-tier { capacity = burst, refill = tokens/sec (≈ sustained rate) }.
const SOCKET_TIERS: Record<string, { cap: number; refill: number }> = {
  ai:    { cap: 5,  refill: 6 / 60 },    // stakeClaim / challengeClaim / summarize — paid AI, ~6/min
  msg:   { cap: 12, refill: 30 / 60 },   // sendMessage — fires a paid claim-eval per message; burst 12 then ~30/min
  write: { cap: 20, refill: 30 / 60 },   // polls, reactions, edits, positions, invites, mod actions, joins — ~30/min
  light: { cap: 30, refill: 3 },         // typing, join*, floor/pass, rapid toggles — ~180/min
};
const SOCKET_GLOBAL = { cap: 40, refill: 15 };   // overall backstop across all events, ~900/min
const EVENT_TIER: Record<string, keyof typeof SOCKET_TIERS> = {
  sendMessage: "msg",
  stakeClaim: "ai", challengeClaim: "ai", summarize: "ai",
  createPoll: "write", votePoll: "write", closePoll: "write",
  addReaction: "write", editMessage: "write", deleteMessage: "write",
  setPosition: "write", setDebateMode: "write", setRoomDefaultMode: "write", setStances: "write",
  setSlowMode: "write", setRoomLock: "write", muteUser: "write", unmuteUser: "write",
  promoteModerator: "write", demoteModerator: "write",
  kick: "write", grantSeat: "write", revokeSeat: "write", requestSeat: "write",
  sendInvite: "write", respondInvite: "write",
  rapidQueueJoin: "write",
  typing: "light", stopTyping: "light", claimFloor: "light", passTurn: "light",
  rapidMoveOn: "light", rapidMoveOnCancel: "light", rapidQueueLeave: "light", rapidLeave: "light", rapidForceEnd: "light",
};
// Connection-critical: a client re-emits these on every (re)connect to re-attach to
// its room/channel, and a dropped one silently detaches the user (they stop getting
// messages until refresh). So they skip the per-tier limit and ride only the global
// backstop — a legit reconnect emits ~3 of them and never trips it, while a genuine
// flood still hits the global ceiling. Password brute-force is braked separately.
const JOIN_EVENTS = new Set(["joinRoom", "joinChannel", "joinSidebar"]);
// Sweep buckets untouched for 15 min (fully replenished, so dropping them can't
// grant a burst) to bound memory.
setInterval(() => {
  const cutoff = Date.now() - 15 * 60_000;
  for (const [k, b] of socketBuckets.entries()) if (b.last < cutoff) socketBuckets.delete(k);
}, 5 * 60_000).unref?.();

// Private-room password brute-force brake: after N wrong guesses per (user, room)
// in a window, refuse further attempts (and skip the CPU-costly bcrypt.compare)
// until it lapses. Shared by socket joinRoom and REST /api/rooms/:name/auth.
const pwFails = new Map<string, { count: number; last: number }>();
const PW_WINDOW_MS = 60_000;
const PW_MAX_FAILS = 6;
function pwBlocked(userId: string, roomName: string): boolean {
  const e = pwFails.get(`${userId}:${roomName}`);
  if (!e) return false;
  if (Date.now() - e.last > PW_WINDOW_MS) { pwFails.delete(`${userId}:${roomName}`); return false; }
  return e.count >= PW_MAX_FAILS;
}
function pwRecordFail(userId: string, roomName: string): void {
  const key = `${userId}:${roomName}`;
  const e = pwFails.get(key);
  const now = Date.now();
  if (!e || now - e.last > PW_WINDOW_MS) pwFails.set(key, { count: 1, last: now });
  else { e.count++; e.last = now; }
}
function pwClear(userId: string, roomName: string): void { pwFails.delete(`${userId}:${roomName}`); }

io.on("connection", (socket) => {
  const socketUser = (socket as any).user as { id: string; username: string };

  // Rate-limit every inbound event before it reaches a handler. Global backstop
  // first, then the per-event-class bucket. On exceed, drop the event (don't call
  // next) and tell the client so it can back off / clear any pending spinner.
  socket.use(([event, ..._args]: [string, ...any[]], next: (err?: Error) => void) => {
    const uid = socketUser.id;
    if (!bucketAllow(`g:${uid}`, SOCKET_GLOBAL.cap, SOCKET_GLOBAL.refill)) {
      socket.emit("rateLimited", { event, scope: "global" }); return;
    }
    if (JOIN_EVENTS.has(event)) return next();   // connection-critical — global backstop only
    const tierName = EVENT_TIER[event] ?? "write";
    const tier = SOCKET_TIERS[tierName];
    if (!bucketAllow(`${tierName}:${uid}`, tier.cap, tier.refill)) {
      socket.emit("rateLimited", { event, scope: tierName }); return;
    }
    next();
  });

  // Register socket for notification delivery
  if (!userSockets.has(socketUser.id)) userSockets.set(socketUser.id, new Set());
  userSockets.get(socketUser.id)!.add(socket.id);

  // Back within the grace period — the round they were in carries on.
  const pendingDrop = rapidDisconnects.get(socketUser.id);
  if (pendingDrop) { clearTimeout(pendingDrop); rapidDisconnects.delete(socketUser.id); }

  socket.on("disconnect", () => {
    leavePresence(socket.id);
    const sids = userSockets.get(socketUser.id);
    if (sids) {
      sids.delete(socket.id);
      if (sids.size === 0) userSockets.delete(socketUser.id);
    }
    // Skipped if they still have another socket open.
    if (!userSockets.has(socketUser.id)) {
      // Never pair someone who closed the tab.
      leaveRapidQueue(socketUser.id).catch(() => {});
      // But don't forfeit them on the spot either. A refresh, a phone
      // switching networks, a laptop lid — each is a disconnect, and each used
      // to hand the opponent the round. A real exit still forfeits, a few
      // seconds later; walking out through the app forfeits at once (rapidLeave).
      const uid = socketUser.id;
      if (!rapidDisconnects.has(uid)) {
        rapidDisconnects.set(uid, setTimeout(() => {
          rapidDisconnects.delete(uid);
          if (!userSockets.has(uid)) resolveRapidMatchesFor(uid).catch(() => {});
        }, RAPID_RECONNECT_GRACE_MS));
      }
    }
  });

  // "Move on" — an offer to end on the bar, which only lands if the other side
  // agrees. One press cannot end a round: that's what made bailing while ahead
  // the winning move. If you want out unilaterally you leave, and leaving
  // forfeits.
  socket.on("rapidMoveOn", async (payload: { roomName?: string }) => {
    const roomName = payload?.roomName;
    if (!roomName) return;
    try {
      const rows = await prisma.$queryRawUnsafe<{ challengerId: string; challengedId: string }[]>(
        `SELECT "challengerId","challengedId" FROM "CompetitiveMatch"
         WHERE "roomName"=$1 AND status='active' AND "isRapid"=TRUE AND ($2 IN ("challengerId","challengedId"))
         LIMIT 1`,
        roomName, socketUser.id,
      );
      if (!rows.length) return;   // not their round to end
      const { challengerId, challengedId } = rows[0];

      let votes = rapidMoveOnVotes.get(roomName);
      if (!votes) { votes = new Set(); rapidMoveOnVotes.set(roomName, votes); }
      votes.add(socketUser.id);

      if (votes.has(challengerId) && votes.has(challengedId)) {
        rapidMoveOnVotes.delete(roomName);
        await settleRapidOnBar(roomName);
        return;
      }

      // Tell them both where the offer stands.
      io.to(roomName).emit("rapidMoveOnOffered", { roomName, by: socketUser.id });
    } catch (e) { console.error("[rapidMoveOn]", e); }
  });

  // Take the offer back — you're staying in.
  socket.on("rapidMoveOnCancel", (payload: { roomName?: string }) => {
    const roomName = payload?.roomName;
    if (!roomName) return;
    const votes = rapidMoveOnVotes.get(roomName);
    if (!votes?.delete(socketUser.id)) return;
    if (!votes.size) rapidMoveOnVotes.delete(roomName);
    io.to(roomName).emit("rapidMoveOnWithdrawn", { roomName, by: socketUser.id });
  });

  // Ending a round alone, when the other side won't agree to move on. Settles
  // on the bar like a mutual move-on, within the limits in rapidForceEndCheck.
  socket.on("rapidForceEnd", async (payload: { roomName?: string }) => {
    const roomName = payload?.roomName;
    if (!roomName) return;
    try {
      const state = await loadActiveRapid(roomName);
      if (!state) return;
      if (socketUser.id !== state.match.challengerId && socketUser.id !== state.match.challengedId) return;
      const check = await rapidForceEndCheck(state, socketUser.id);
      if (!check.ok) { socket.emit("error", { message: check.message }); return; }
      rapidMoveOnVotes.delete(roomName);
      await settleRapidOnBar(roomName, { by: socketUser.id, reason: check.reason });
    } catch (e) { console.error("[rapidForceEnd]", e); }
  });

  // Walking out of a round. "Leaving forfeits" was only enforced on socket
  // disconnect — but navigating elsewhere in the app keeps the socket open, so
  // a player who clicked away left the round 'active' and their opponent
  // pressing "move on" to someone who would never agree.
  socket.on("rapidLeave", async (payload: { roomName?: string }) => {
    const roomName = payload?.roomName;
    if (!roomName) return;
    try {
      const rows = await prisma.$queryRawUnsafe<{ roomName: string }[]>(
        `SELECT "roomName" FROM "CompetitiveMatch"
         WHERE "roomName"=$1 AND status='active' AND "isRapid"=TRUE AND ($2 IN ("challengerId","challengedId"))
         LIMIT 1`,
        roomName, socketUser.id,
      );
      if (!rows.length) return;   // not theirs, or already over
      await forfeitRapidRound(roomName, socketUser.id);
    } catch (e) { console.error("[rapidLeave]", e); }
  });

  socket.on("rapidQueueJoin", async (payload: { categoryId?: string | null }) => {
    try {
      const raw = payload?.categoryId ?? null;
      const categoryId = raw && isCategoryId(raw) ? raw : null;   // unknown category => any

      // Pairing needs a claim BOTH of you have taken a side on, so someone with
      // a handful of positions mostly can't be matched at all — they'd sit in
      // the queue watching it fail for reasons they can't see. The gate is a
      // matching requirement first and an onboarding step second.
      const positions = await beliefCount(prisma, socketUser.id);
      if (positions < DECK_GATE) {
        socket.emit("rapidNeedsDeck", { positioned: positions, gate: DECK_GATE });
        return;
      }

      const pairing = await joinRapidQueue(socketUser.id, categoryId);
      if (!pairing) {
        socket.emit("rapidQueueWaiting", { categoryId });
        return;
      }
      try {
        await startRapidMatch(pairing);
      } catch (e) {
        console.error("[startRapidMatch]", e);
        // Both players were already claimed out of the pool, so tell each of
        // them it fell through — otherwise the one who was waiting just hangs.
        for (const side of [pairing.a, pairing.b]) {
          for (const sid of userSockets.get(side.userId) ?? []) {
            io.to(sid).emit("rapidQueueLeft", {});
            io.to(sid).emit("error", { message: "Could not start the round. Try again." });
          }
        }
      }
    } catch (e) {
      console.error("[rapidQueueJoin]", e);
      socket.emit("error", { message: "Could not join the queue." });
      leaveRapidQueue(socketUser.id).catch(() => {});
    }
  });

  socket.on("rapidQueueLeave", async () => {
    await leaveRapidQueue(socketUser.id);
    socket.emit("rapidQueueLeft", {});
  });

  socket.on("joinRoom", async (payload: { roomId: string; roomName: string; password?: string }) => {
    const { roomName, password } = payload;
    try {
      const room = await prisma.room.findUnique({ where: { name: roomName } });
      if (!room) { socket.emit("roomDeleted"); return; }

      // The socket channel is derived from the room we are about to AUTHORISE,
      // never from payload.roomId. These are the same string for any honest
      // client (the client's "roomId" is the room name), but they are two
      // separate payload fields, and joining the one we didn't check was a full
      // private-room bypass: authorise `roomName` = some public room, then
      // socket.join(payload.roomId) = a private room's channel. That put the
      // private room into socket.rooms, which is exactly what
      // userMayAccessRoom() accepts as proof the password was cleared — so it
      // granted both read (broadcasts target this string) and write
      // (sendMessage/createPoll/votePoll/joinChannel/sendInvite all gate on it).
      const roomId = room.name;

      if (room.isDM && room.participant1Id !== socketUser.id && room.participant2Id !== socketUser.id) {
        socket.emit("roomDeleted"); return;
      }
      if (room.isPrivate && room.password) {
        const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
        const isAdmin = requestingUser?.isAdmin ?? false;
        const isCreator = room.creatorId === socketUser.id;
        if (!isAdmin && !isCreator) {
          if (!password) { socket.emit("error", { message: "Password required." }); return; }
          if (pwBlocked(socketUser.id, roomName)) { socket.emit("error", { message: "Too many attempts. Wait a minute and try again." }); return; }
          const valid = await bcrypt.compare(password, room.password);
          if (!valid) { pwRecordFail(socketUser.id, roomName); socket.emit("error", { message: "Incorrect password." }); return; }
          pwClear(socketUser.id, roomName);
        }
      }
      // A recently kicked user can't walk straight back in (owner/admin exempt).
      if (isKickBlocked(roomName, socketUser.id) && room.creatorId !== socketUser.id) {
        const ru = await prisma.user.findUnique({ where: { id: socketUser.id }, select: { isAdmin: true } });
        if (!ru?.isAdmin) { socket.emit("kicked", { roomId }); return; }
      }
      // A full room admits its members, not newcomers. (Spectating a match
      // isn't membership, and matches have no limit.)
      if (await roomFullFor(prisma, socketUser.id, room as any)) {
        socket.emit("roomFull", { roomId, message: ROOM_FULL });
        return;
      }

      socket.data.roomDbId = room.id;
      socket.data.roomId = roomId;

      // One room per socket. Nothing ever left the previous one: navigating
      // between rooms in a tab reuses the socket, so every room you'd visited
      // kept sending its events to whatever room page you were on — another
      // room's member list, lock state and typists in this one; a Rapid round
      // you'd spectated ending as a "You Lost" overlay in the round you were
      // playing. And you stayed listed as online in all of them. Leave them and
      // their channels — but not this room's own channels: on a reconnect the
      // client's joinChannel races this handler and may already have landed.
      const ownChannels = new Set(
        ((await (prisma as any).channel.findMany({ where: { roomId: room.id }, select: { id: true } }).catch(() => [])) as { id: string }[])
          .map((c) => `channel:${c.id}`),
      );
      for (const r of [...socket.rooms]) {
        if (r !== socket.id && r !== roomId && !ownChannels.has(r)) socket.leave(r);
      }
      leavePresence(socket.id, roomId);

      socket.join(roomId);

      // Replay any pending "move on" offer to a (re)joining client. The votes
      // live only in server memory, so a remount mid-round would otherwise show
      // neither side's offer — and the opponent could settle the round on a vote
      // this client was never told about. Only present for a rapid round that's
      // mid-negotiation, so its absence is the common case.
      const pendingVotes = rapidMoveOnVotes.get(roomName);
      if (pendingVotes && pendingVotes.size) {
        socket.emit("rapidMoveOnState", { roomName, voters: Array.from(pendingVotes) });
      }

      // Presence — include fishbowl role if applicable
      const isFishbowl = !!(room as any).isFishbowl;
      let fishbowlRole = "PARTICIPANT";
      if (isFishbowl) fishbowlRole = await getFishbowlRole(socketUser.id, room.id);
      if (!presence.has(roomId)) presence.set(roomId, new Map());
      presence.get(roomId)!.set(socket.id, {
        userId: socketUser.id, username: socketUser.username,
        ...(isFishbowl ? { role: fishbowlRole } : {}),
      });
      broadcastPresence(roomId);
      if (isFishbowl) socket.emit("fishbowlRole", fishbowlRole);

      // Send room meta (without password hash)
      const { password: _pw, ...roomMeta } = room as any;
      let stances: string[] = [];
      let stanceCooldown = 0;
      let metaIsFishbowl = false;
      let metaFishbowlSeats: number | null = null;
      let spectatorChatChannelId: string | null = null;
      let metaMatchConfig: string | null = null;
      let metaIsBotRoom = false;
      let metaBotId: string | null = null;
      let metaSlowMode = 0;
      let metaIsLocked = false;
      try {
        const stRow = await prisma.$queryRawUnsafe<{
          stances: string | null; stanceCooldown: number | null;
          isFishbowl: boolean; fishbowlSeats: number | null;
          matchConfig: string | null; isBotRoom: boolean; botId: string | null;
          slowModeSeconds: number | null; isLocked: boolean | null;
        }[]>(
          `SELECT "stances", "stanceCooldown", "isFishbowl", "fishbowlSeats", "matchConfig", "isBotRoom", "botId", "slowModeSeconds", "isLocked" FROM "Room" WHERE "id" = $1`, room.id
        );
        if (stRow[0]?.stances) stances = JSON.parse(stRow[0].stances);
        if (stRow[0]?.stanceCooldown) stanceCooldown = stRow[0].stanceCooldown;
        metaIsFishbowl = stRow[0]?.isFishbowl ?? false;
        metaFishbowlSeats = stRow[0]?.fishbowlSeats ?? null;
        metaMatchConfig = stRow[0]?.matchConfig ?? null;
        metaIsBotRoom = stRow[0]?.isBotRoom ?? false;
        metaBotId = stRow[0]?.botId ?? null;
        metaSlowMode = Number(stRow[0]?.slowModeSeconds ?? 0);
        metaIsLocked = !!stRow[0]?.isLocked;
      } catch { /* columns may not exist yet */ }
      // Prime the moderation-config cache so the first send in this room is a Map read.
      roomModConfig.set(roomId, { slowModeSeconds: metaSlowMode, isLocked: metaIsLocked });
      const metaModeratorIds = await getRoomModeratorIds(room.id);
      const metaMutedIds = activeMutedIds(roomId);
      // The joining user's own mute expiry (0 = indefinite, null = not muted), so
      // their composer knows when to auto-unlock without waiting for another event.
      const metaMyMuteUntil = isMuted(roomId, socketUser.id) ? (roomMutes.get(roomId)?.get(socketUser.id) ?? null) : null;
      if (metaIsFishbowl) {
        try {
          const scRows = await prisma.$queryRawUnsafe<{ id: string }[]>(
            `SELECT "id" FROM "Channel" WHERE "roomId" = $1 AND "isSpectatorChat" = true LIMIT 1`, room.id
          );
          spectatorChatChannelId = scRows[0]?.id ?? null;
          if (spectatorChatChannelId) socket.join(`channel:${spectatorChatChannelId}`);
        } catch { /* ignore */ }
      }
      // A custom opponent isn't in the client's built-in bot list, so the room
      // header read "vs Bot". Its name comes along with the room.
      let metaBotName: string | null = null;
      if (metaIsBotRoom && metaBotId && !isBuiltinBot(metaBotId)) {
        const b = await prisma.$queryRawUnsafe<{ name: string }[]>(
          `SELECT name FROM "CustomBot" WHERE id = $1 LIMIT 1`, metaBotId).catch(() => [] as { name: string }[]);
        metaBotName = b[0]?.name ?? "Custom opponent";
      }
      socket.emit("roomMeta", { ...roomMeta, stances, stanceCooldown, isFishbowl: metaIsFishbowl, fishbowlSeats: metaFishbowlSeats, spectatorChatChannelId, matchConfig: metaMatchConfig, isBotRoom: metaIsBotRoom, botId: metaBotId, botName: metaBotName, slowModeSeconds: metaSlowMode, isLocked: metaIsLocked, moderatorIds: metaModeratorIds, mutedUserIds: metaMutedIds, myMuteUntil: metaMyMuteUntil });

      // Bot rooms: emit history (no channels, so this is the only delivery path)
      // and trigger bot opening if botFirst is set
      if (metaIsBotRoom) {
        try {
          const botHistory = await prisma.message.findMany({
            where: { roomId: room.id },
            orderBy: { createdAt: "desc" },
            take: 50,
            include: { user: true },
          });
          botHistory.reverse();
          socket.emit("history", await loadWithReactions(botHistory));

          const cfg = metaMatchConfig ? JSON.parse(metaMatchConfig) : null;
          console.log("[BotFirst] joinRoom", { roomName: room.name, botFirst: cfg?.botFirst, botId: metaBotId });
          if (cfg?.botFirst && metaBotId) {
            const msgCount = await prisma.message.count({ where: { roomId: room.id } });
            console.log("[BotFirst] msgCount=", msgCount, "pending=", botOpeningPending.has(room.id));
            if (msgCount === 0 && !botOpeningPending.has(room.id)) {
              botOpeningPending.add(room.id);
              console.log("[BotFirst] firing respondAsBot from joinRoom", { botId: metaBotId, roomName: room.name });
              respondAsBot(room.id, room.name, metaBotId, "", null, io, prisma, true)
                .finally(() => botOpeningPending.delete(room.id));
            }
          }
        } catch (e) { console.error("[BotFirst] joinRoom error", e); }
      }

      // Restore this room's DEFAULT debate mode (persisted), so new channels seed
      // from it and the room panel reflects it. Per-channel turn state is emitted in
      // joinChannel — each channel runs its own structured debate.
      if (!roomDefaultMode.has(roomId)) {
        try {
          const savedMode = await redis.get(`debate:default:${roomId}`);
          if (savedMode === "structured" || savedMode === "open") roomDefaultMode.set(roomId, savedMode);
        } catch { /* redis unavailable */ }
      }
      socket.emit("roomDefaultMode", { roomId, mode: roomDefaultMode.get(roomId) ?? "open" });

      // Emit current debate positions for this room
      const roomPositions = debatePositions.get(roomId);
      if (roomPositions) {
        socket.emit("debatePositions", Array.from(roomPositions.values()));
      } else {
        // Load persisted positions from DB and hydrate in-memory
        try {
          const persisted = await prisma.$queryRawUnsafe<{ userId: string; position: string }[]>(
            `SELECT "userId", "position"::text FROM "UserPosition" WHERE "roomId" = $1`, room.id
          );
          if (persisted.length > 0) {
            const map = new Map<string, { userId: string; username: string; position: string }>();
            for (const p of persisted) {
              const user = await prisma.user.findUnique({ where: { id: p.userId }, select: { username: true } });
              if (user) map.set(p.userId, { userId: p.userId, username: user.username, position: p.position });
            }
            debatePositions.set(roomId, map);
            socket.emit("debatePositions", Array.from(map.values()));
          }
        } catch { /* table may not exist yet */ }
      }

      // For DMs and competitive rooms: emit history directly (no channels)
      if (room.isDM || isMatchRoomName(room.name)) {
        const history = await prisma.message.findMany({
          where: { roomId: room.id },
          orderBy: { createdAt: "desc" },
          take: 50,
          include: { user: true },
        });
        history.reverse();
        socket.emit("history", await loadWithReactions(history));
      }
    } catch (err) {
      console.error("joinRoom error:", err);
    }
  });

  // Join a specific channel within a room — emits its history
  socket.on("joinChannel", async (payload: { channelId: string }) => {
    const { channelId } = payload;
    try {
      // Leave any previously joined channel socket rooms
      for (const room of socket.rooms) {
        if (room.startsWith("channel:")) socket.leave(room);
      }

      const channel = await prisma.channel.findUnique({ where: { id: channelId }, include: { room: true } });
      if (!channel) { socket.emit("error", { message: "Channel not found." }); return; }

      // Reading a channel is reading its parent room. Gate on the same access as
      // joinRoom so an outsider can't pull a private room's channel history — or
      // subscribe to its live messages — without having been admitted to the room.
      if (!(await userMayAccessRoom(socketUser.id, socket.rooms, channel.room as any))
          || isKickBlocked(channel.room.name, socketUser.id)) {
        socket.emit("error", { message: "You don't have access to this channel." });
        return;
      }

      socket.join(`channel:${channelId}`);

      // Note: bot-first opening is triggered in joinRoom, not here —
      // bot rooms have no channels so joinChannel is never called for them.

      const history = await prisma.message.findMany({
        where: { channelId },
        orderBy: { createdAt: "desc" },
        take: 50,
        include: { user: true },
      });
      history.reverse();
      socket.emit("channelHistory", { channelId, messages: await loadWithReactions(history) });

      // Emit channel-level positions for sub-debate channels — rehydrate from the
      // ChannelPosition table if the in-memory map was cleared (e.g. after a
      // restart), so a returning debater's sub-debate stance isn't reset.
      try {
        if ((channel as any).isSubDebate) {
          let chPos = channelPositions.get(channelId);
          if (!chPos || chPos.size === 0) {
            const rows = await prisma.$queryRawUnsafe<{ userId: string; position: string; username: string }[]>(
              `SELECT cp."userId", cp."position", u."username"
               FROM "ChannelPosition" cp JOIN "User" u ON u.id = cp."userId"
               WHERE cp."channelId" = $1`, channelId,
            ).catch(() => [] as any[]);
            if (rows.length) {
              const map = new Map<string, { userId: string; username: string; position: string }>();
              for (const r of rows) map.set(r.userId, { userId: r.userId, username: r.username, position: r.position });
              channelPositions.set(channelId, map);
              chPos = map;
            }
          }
          if (chPos) socket.emit("channelPositions", { channelId, positions: Array.from(chPos.values()) });
        }
      } catch { /* ignore */ }

      // Emit this channel's structured-debate turn state. Each channel runs its own
      // debate, seeded from the room default; side channels and sub-debates are never
      // structured (getArenaTurn also restores a persisted turn after a restart).
      if (!(channel as any).isSidebar && !(channel as any).isSpectatorChat) {
        const roomName = (channel as any).room?.name ?? channel.roomId;
        const turn = await getArenaTurn(roomName, channelId, !!(channel as any).isSubDebate);
        socket.emit("debateTurnUpdate", { ...turn, channelId });
        // Replay an in-progress pass-turn vote so a (re)joining client isn't blind to
        // a decision that could complete on state they were never shown.
        if (turn.mode === "structured") {
          const votes = passTurnVotes.get(channelId);
          if (votes && votes.size) {
            const sideMembers = presentSideMembers(roomName, channelId, turn.currentSide);
            const sideSet = new Set(sideMembers);
            const effective = Array.from(votes).filter(uid => sideSet.has(uid));
            if (effective.length) socket.emit("passVoteUpdate", { roomId: roomName, channelId, side: turn.currentSide, voters: effective, needed: Math.floor(sideMembers.length / 2) + 1 });
          }
        }
      }

      // Emit sidebar channel for this channel (null if none) — skip for sidebar channels themselves
      if (!(channel as any).isSidebar) {
        let sbId = channelSidebars.get(channelId);
        if (!sbId) {
          try {
            const sb = await (prisma as any).channel.findFirst({ where: { parentChannelId: channelId, isSidebar: true } });
            if (sb) { channelSidebars.set(channelId, sb.id); sbId = sb.id; }
          } catch { /* parentChannelId column may not exist yet */ }
        }
        socket.emit("sidebarChannel", sbId ? { id: sbId, name: "side chat" } : null);
      }
    } catch (err) {
      console.error("joinChannel error:", err);
    }
  });

  // Join a sidebar channel without leaving the main channel or emitting history
  socket.on("joinSidebar", async ({ channelId }: { channelId: string }) => {
    try {
      const channel = await (prisma as any).channel.findUnique({ where: { id: channelId }, include: { room: true } });
      if (!channel?.isSidebar) return;
      // Same gate as joinChannel: holding a private room's side-chat id (an
      // ex-member, say) mustn't be enough to subscribe to it.
      if (!(await userMayAccessRoom(socketUser.id, socket.rooms, channel.room as any))
          || isKickBlocked(channel.room.name, socketUser.id)) return;
      socket.join(`channel:${channelId}`);
    } catch (err) {
      console.error("joinSidebar error:", err);
    }
  });

  socket.on("kick", async ({ roomId, targetUserId }: { roomId: string; targetUserId: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      const isAdmin = requestingUser?.isAdmin ?? false;
      // A Battle Grounds challenger is its room's creator, so this let one
      // debater kick the other mid-match and argue alone.
      if (isMatchRoomName(room.name) && !isAdmin) {
        socket.emit("error", { message: "Nobody can be kicked from a match." });
        return;
      }
      const isOwnerAdmin = room.creatorId === socketUser.id || isAdmin;
      if (!isOwnerAdmin && !(await isRoomModerator(socketUser.id, room.id))) {
        socket.emit("error", { message: "Only moderators can kick members." });
        return;
      }
      // A moderator can't kick the owner or a fellow moderator — only the owner/admin can.
      if (!isOwnerAdmin && (targetUserId === room.creatorId || await isRoomModerator(targetUserId, room.id))) {
        socket.emit("error", { message: "You can't kick another moderator." });
        return;
      }
      // Actually remove them: drop their RoomMember row so it's a real removal
      // (they leave the room and their joined list), and record a short re-entry
      // block so they can't rejoin the same second.
      await prisma.roomMember.deleteMany({ where: { userId: targetUserId, roomId: room.id } }).catch(() => {});
      // A kick also strips any moderator standing so re-entry after the block isn't
      // a silent return to power. Only meaningful when the owner/admin kicks a mod.
      await prisma.$executeRawUnsafe(`DELETE FROM "RoomModerator" WHERE "roomId" = $1 AND "userId" = $2`, room.id, targetUserId).catch(() => {});
      io.to(roomId).emit("moderatorsUpdated", { roomId, moderatorIds: await getRoomModeratorIds(room.id) });
      let km = roomKicks.get(roomId);
      if (!km) { km = new Map(); roomKicks.set(roomId, km); }
      km.set(targetUserId, Date.now() + KICK_BLOCK_MS);
      // Disconnect the target's sockets in this room and notify them.
      const members = presence.get(roomId);
      if (members) {
        for (const [sid, info] of members.entries()) {
          if (info.userId === targetUserId) {
            const targetSocket = io.sockets.sockets.get(sid);
            if (targetSocket) {
              targetSocket.emit("kicked", { roomId });
              targetSocket.leave(roomId);
              // And the room's channels. Leaving only the room kept every
              // `channel:*` subscription, so a kicked user went on receiving
              // the room's live messages — in a private room, too.
              for (const r of targetSocket.rooms) if (r.startsWith("channel:")) targetSocket.leave(r);
            }
            members.delete(sid);
          }
        }
        broadcastPresence(roomId);
      }
    } catch (err) {
      console.error("kick error:", err);
    }
  });

  socket.on("requestSeat", async ({ roomId }: { roomId: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room?.creatorId) return;
      const ownerSockets = userSockets.get(room.creatorId);
      if (ownerSockets) {
        for (const sid of ownerSockets) {
          io.to(sid).emit("seatRequest", { userId: socketUser.id, username: socketUser.username, roomId });
        }
      }
    } catch (err) { console.error("requestSeat error:", err); }
  });

  socket.on("grantSeat", async ({ roomId, targetUserId }: { roomId: string; targetUserId: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (!(await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false))) {
        socket.emit("error", { message: "Only moderators can grant seats." }); return;
      }
      if (!(room as any).isFishbowl) return;   // seats are a fishbowl thing
      const fishbowlSeats = (room as any).fishbowlSeats ?? 4;
      // Count and seat under one per-room lock: two grants (or a grant and a
      // join) for the last seat used to both pass the count. And only a
      // spectator who is actually a member can be seated — a grant to anyone
      // else changed no row but still told them they had a seat.
      const outcome = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, seatLockKey(room.id));
        const countRows = await tx.$queryRawUnsafe<{ count: string }[]>(
          `SELECT COUNT(*)::text as count FROM "RoomMember" WHERE "roomId" = $1 AND "role" = 'PARTICIPANT'`, room.id
        );
        if (parseInt(countRows[0]?.count ?? "0") >= fishbowlSeats) return "full";
        const seated = await tx.$executeRawUnsafe(
          `UPDATE "RoomMember" SET "role" = 'PARTICIPANT' WHERE "userId" = $1 AND "roomId" = $2 AND "role" = 'SPECTATOR'`,
          targetUserId, room.id
        );
        return seated === 1 ? "seated" : "not-spectator";
      });
      if (outcome === "full") { socket.emit("error", { message: "No seats available." }); return; }
      if (outcome !== "seated") { socket.emit("error", { message: "That person isn't a spectator here." }); return; }
      const members = presence.get(roomId);
      if (members) {
        for (const [sid, info] of members.entries()) {
          if (info.userId === targetUserId) members.set(sid, { ...info, role: "PARTICIPANT" });
        }
      }
      const targetSockets = userSockets.get(targetUserId);
      if (targetSockets) {
        for (const sid of targetSockets) io.to(sid).emit("fishbowlRole", "PARTICIPANT");
      }
      broadcastPresence(roomId);
    } catch (err) { console.error("grantSeat error:", err); }
  });

  socket.on("revokeSeat", async ({ roomId, targetUserId }: { roomId: string; targetUserId: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      const revokeIsOwnerAdmin = room.creatorId === socketUser.id || !!requestingUser?.isAdmin;
      if (!revokeIsOwnerAdmin && !(await isRoomModerator(socketUser.id, room.id))) {
        socket.emit("error", { message: "Only moderators can revoke seats." }); return;
      }
      // A moderator can't demote the owner or a fellow moderator (which in a fishbowl
      // would silence them) — only the owner/admin can. Mirrors kick/mute protection.
      if (!revokeIsOwnerAdmin && (targetUserId === room.creatorId || await isRoomModerator(targetUserId, room.id))) {
        socket.emit("error", { message: "You can't change another moderator's seat." }); return;
      }
      // Seats are a fishbowl thing. Elsewhere a "revoke" would only have wiped
      // someone's side without making them a spectator of anything.
      if (!(room as any).isFishbowl) return;
      const unseated = await prisma.$executeRawUnsafe(
        `UPDATE "RoomMember" SET "role" = 'SPECTATOR' WHERE "userId" = $1 AND "roomId" = $2 AND "role" = 'PARTICIPANT'`,
        targetUserId, room.id
      );
      if (unseated !== 1) return;
      const members = presence.get(roomId);
      if (members) {
        for (const [sid, info] of members.entries()) {
          if (info.userId === targetUserId) members.set(sid, { ...info, role: "SPECTATOR" });
        }
      }
      // Their side, pass vote and — if they hold it — the floor go with the seat.
      await clearDebateStanding(room.name, room.id, targetUserId);
      const targetSockets = userSockets.get(targetUserId);
      if (targetSockets) {
        for (const sid of targetSockets) io.to(sid).emit("fishbowlRole", "SPECTATOR");
      }
      broadcastPresence(roomId);
    } catch (err) { console.error("revokeSeat error:", err); }
  });

  socket.on(
    "sendMessage",
    async (payload: { roomId: string; content: string; channelId?: string }) => {
      const { roomId, channelId } = payload;
      // Identity is the socket's verified session, never the payload. The
      // client still sends userId/username out of habit; they are ignored.
      const username = socketUser.username;
      const rawContent = payload.content?.trim().replace(/\0/g, "") ?? "";
      if (!rawContent) return;

      const isImage = rawContent.startsWith('{"type":"image"');
      if (isImage && rawContent.length > 8_000_000) {
        socket.emit("error", { message: "Image is too large to send." });
        return;
      }

      const content = isImage ? rawContent : rawContent.slice(0, 2000);
      // Trivial acks skip the paid AI chain (claim eval + bot reply) below.
      const trivial = isTrivialForAI(content);

      if (!isImage && containsSlur(content)) {
        socket.emit("error", { message: "Message contains prohibited language and was not sent." });
        return;
      }

      try {
        // By verified id. This used to look the sender up by a username taken
        // straight from the payload and CREATE the account when it didn't
        // exist — empty password, fabricated @chat.local email. So sending a
        // message as any unused name silently minted that account, with no
        // registration and no email verification, and sending one as an
        // existing name posted as that person. Both are gone: the socket only
        // connects with a session token, and the sender is whoever it names.
        const user = await prisma.user.findUnique({ where: { id: socketUser.id } });
        if (!user) return;   // valid token for a user since deleted
        bumpDailyStreak(user.id).catch(() => {});

        const room = await prisma.room.findUnique({ where: { name: roomId } });
        if (!room) { socket.emit("roomDeleted"); return; }

        // Membership gate. joinRoom enforces DM-participant and private-password
        // access, but sendMessage looks the room up by name straight from the
        // payload, so without this an outsider could inject a message into another
        // pair's DM or into a password room they never entered (the broadcast
        // still reaches the real occupants). Public rooms stay open to everyone.
        if (!(await userMayAccessRoom(user.id, socket.rooms, room as any)) || isKickBlocked(room.name, user.id)) {
          socket.emit("error", { message: "You don't have access to this room." });
          return;
        }

        // A bot match is its creator's. Anyone who knew an arena room's name
        // could post into someone else's — triggering a paid bot reply and a
        // claim evaluation, and getting free bot debates past the daily cap.
        if (room.name.startsWith("arena-") && room.creatorId && room.creatorId !== user.id) {
          socket.emit("error", { message: "This is someone else's match." });
          return;
        }

        // A match is between its debaters. Match rooms are public, so the gate
        // above admits anyone — and spectating was read-only only on the client,
        // so opening a round's URL without ?spectate=1 let you post into it.
        const isCompetitiveRoom = isMatchRoomName(room.name);
        const match = isCompetitiveRoom ? await matchContext(room.id) : null;
        if (match && match.participants.length && !match.participants.includes(user.id)) {
          socket.emit("error", { message: "Only the debaters can speak in this match." });
          return;
        }
        // A Rapid round takes messages only while it's live. Once both sides
        // agree to end it the round is 'closing' while its last verdicts come in,
        // and a message slipped into that gap would be judged in time to count
        // against an opponent who has already stopped.
        // Text only, in every match: an image is never judged, yet in Rapid it
        // took a turn and counted toward the floor, and in Battle Grounds and
        // bracket matches it counted as an exchange.
        if (isCompetitiveRoom && isImage) {
          socket.emit("error", { message: match?.isRapid ? "Rapid rounds are text only." : "Matches are text only." });
          return;
        }
        if (match?.isRapid) {
          const st = await prisma.$queryRawUnsafe<{ status: string }[]>(
            `SELECT status FROM "CompetitiveMatch" WHERE "roomName"=$1 LIMIT 1`, room.name,
          );
          if (st[0] && st[0].status !== "active") {
            socket.emit("error", { message: st[0].status === "closing" ? "You've both moved on — the round is being scored." : "This round is over." });
            return;
          }
        }

        // Enforce fishbowl channel access rules
        let isSidebarMsg = false;
        let isSpectatorChatMsg = false;
        let isChannelOpinionated = false;
        let isSubDebateMsg = false;
        if (channelId) {
          // Every gate above ran for `room`; the message has to land in it.
          if (!(await channelInRoom(channelId, room.id))) {
            socket.emit("error", { message: "That channel isn't part of this room." });
            return;
          }
          try {
            const ch = await (prisma as any).channel.findUnique({ where: { id: channelId } });
            isSidebarMsg = !!(ch as any)?.isSidebar && !(ch as any)?.isSpectatorChat;
            isSpectatorChatMsg = !!(ch as any)?.isSpectatorChat;
            isChannelOpinionated = !!(ch as any)?.isOpinionated;
            isSubDebateMsg = !!(ch as any)?.isSubDebate;
          } catch { /* ignore */ }
        }
        if ((room as any).isFishbowl) {
          const role = await getFishbowlRole(user.id, room.id);
          if (isSpectatorChatMsg) {
            // Spectator chat: only spectators can write
            if (role !== "SPECTATOR") {
              socket.emit("error", { message: "Only spectators can write in the spectator chat." });
              return;
            }
          } else if (role === "SPECTATOR") {
            // All other channels: spectators cannot write
            socket.emit("error", { message: "Spectators cannot send messages." });
            return;
          }
        }

        // Enforce structured debate turn order for THIS channel (the arena). Each
        // channel runs its own debate; side channels are exempt.
        const isOpinionated = isChannelOpinionated || !!(room as any).isOpinionated;
        const arena = channelId ?? roomId;
        // Never in a match: its turns (Rapid) or rules (Battle Grounds) are its
        // own, and a structured state planted on a match's key — persisted for
        // a day — would otherwise gag both debaters.
        if (!isImage && !isSidebarMsg && !isSpectatorChatMsg && !isCompetitiveRoom) {
          const turn = await getArenaTurn(roomId, arena, isSubDebateMsg);
          if (turn.mode === "structured") {
            if (!turn.currentSpeakerId) {
              socket.emit("error", { message: "Claim the floor before speaking." });
              return;
            }
            if (turn.currentSpeakerId !== user.id) {
              socket.emit("error", { message: "It's not your turn to speak." });
              return;
            }
          }
        }

        // ── Moderation gates: mute, room lock, slow mode ──────────────────────
        // Only for the main debate channel of a moderatable room — not DMs, match
        // rooms (comp/arena), or the side chats (sidebar / spectator), whose composers
        // the client leaves ungated. Reads the primed config cache (no await) and
        // reserves the slow-mode slot synchronously, so a burst of sends can't all
        // slip through before the first records its timestamp.
        const moderatable = !(room as any).isDM && !isMatchRoomName(roomId) && !roomId.startsWith("arena-");
        if (moderatable && !isSidebarMsg && !isSpectatorChatMsg) {
          if (isMuted(roomId, user.id)) {
            socket.emit("muted", { roomId, seconds: muteRemainingSec(roomId, user.id) });
            return;
          }
          const modCfg = await getRoomModConfig(roomId);   // hydrates from DB on a cold cache
          if (modCfg.isLocked || modCfg.slowModeSeconds > 0) {
            // Owner, global admin, and room moderators are exempt from lock + slow mode.
            const exempt = room.creatorId === user.id || user.isAdmin || (await isRoomModerator(user.id, room.id));
            if (modCfg.isLocked && !exempt) { socket.emit("roomLocked", { roomId }); return; }
            if (modCfg.slowModeSeconds > 0 && !exempt) {
              const key = `${roomId}:${user.id}`;
              const waitMs = (lastSendAt.get(key) ?? 0) + modCfg.slowModeSeconds * 1000 - Date.now();
              if (waitMs > 0) { socket.emit("slowModeActive", { roomId, seconds: Math.ceil(waitMs / 1000) }); return; }
              lastSendAt.set(key, Date.now());   // reserve before the create await, closing the burst race
            }
          }
        }

        const messageData = { content, senderType: SenderType.HUMAN, roomId: room.id, userId: user.id, channelId: channelId ?? null };
        let message;
        if (match?.isRapid) {
          // A Rapid round is a thread of point and counterpoint: the side
          // arguing FOR opens, then you alternate. Checked and written under a
          // per-room lock, or two quick sends would both see "your turn".
          message = await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `rapid-turn:${room.name}`);
            const cm = await tx.$queryRawUnsafe<any[]>(`SELECT * FROM "CompetitiveMatch" WHERE "roomName"=$1 LIMIT 1`, room.name);
            if (cm[0]) {
              const turn = await rapidTurn(cm[0], room.id, tx);
              if (turn.turnOf !== user.id) return null;
            }
            return tx.message.create({ data: messageData, include: { user: true } });
          });
          if (!message) {
            socket.emit("error", { message: "It's your opponent's turn — wait for their reply." });
            return;
          }
        } else {
          message = await prisma.message.create({ data: messageData, include: { user: true } });
        }

        const emitTarget = channelId ? `channel:${channelId}` : roomId;
        // Live broadcast doesn't pass through mapMessages, so it needs the same
        // author projection — this is the hottest path in the app.
        io.to(emitTarget).emit("message", { ...message, user: publicAuthor((message as any).user), type: "human" });

        // Auto-advance this channel's structured debate turn after speaking (not for
        // sidebar/spectator messages).
        if (!isImage && !isSidebarMsg && !isSpectatorChatMsg) {
          const turn = debateTurns.get(arena);
          if (turn?.mode === "structured" && turn.currentSpeakerId === user.id) {
            const newTurn: DebateTurnState = { mode: "structured", currentSide: nextStance(turn.currentSide, turn.stances), currentSpeakerId: null, currentSpeakerName: null, turnNumber: turn.turnNumber + 1, stances: turn.stances, explicit: turn.explicit };
            setArenaTurn(roomId, arena, newTurn);
            io.to(emitTarget).emit("debateTurnUpdate", { ...newTurn, channelId: arena });
          }
        }

        // Track full exchanges in competitive rooms to update the proposition bar
        if (!isImage && !isSidebarMsg && !isSpectatorChatMsg && isMatchRoomName(room.name)) {
          trackExchangeMessage(room.name, user.id).catch(() => {});
        }

        // Bot auto-reply (fire-and-forget; delay is handled inside respondAsBot)
        // Skip for competitive (human vs human) rooms even if isBotRoom is set
        if (!isImage && !trivial && !isSidebarMsg && !isSpectatorChatMsg && !isCompetitiveRoom && (room as any).isBotRoom && (room as any).botId) {
          scheduleBotReply(room.id, room.name, (room as any).botId as string, content, channelId ?? null);
        }

        // Auto-stake every human message as a claim (skip DMs, images, sidebar,
        // spectator chat, and trivial acks that would only score noise)
        if (!isImage && !trivial && !isSidebarMsg && !isSpectatorChatMsg && !room.isDM) {
          (async () => {
            try {
              const existing = await (prisma as any).claim.findFirst({ where: { messageId: message.id } });
              if (existing) return;
              const claim = await (prisma as any).claim.create({
                data: { messageId: message.id, roomId: room.id, channelId: channelId ?? null, claimantId: user.id, text: content.slice(0, 500), status: "PENDING" },
              });
              io.to(emitTarget).emit("claimStaked", { claimId: claim.id, messageId: message.id, status: "PENDING", claimantId: user.id, challengeCount: 0 });
              // A match's topic lives in matchConfig, not Room.proposition, so
              // claims in a match were rated for "relevance" against nothing —
              // and relevance is a quarter of the score the bar is built on.
              const proposition = (room as any).proposition ?? match?.topic ?? null;
              // The 3 prior messages let the evaluator tell critiques and
              // challenges apart from standalone factual claims.
              const context = await priorContext(room.id, channelId ?? null, message.createdAt);
              const { verdict, reasoning, relevance, evidence, logic, impact, score: claimScore } = await evaluateClaim(content, context, proposition);
              await (prisma as any).claim.update({
                where: { id: claim.id },
                data: { status: verdict, verdict: reasoning, relevance, updatedAt: new Date() },
              });
              await prisma.$executeRawUnsafe(`UPDATE "Claim" SET evidence=$1,logic=$2,impact=$3,score=$4 WHERE id=$5`, evidence, logic, impact, claimScore, claim.id);
              io.to(emitTarget).emit("claimVerdict", { claimId: claim.id, messageId: message.id, status: verdict, reasoning, claimantId: user.id, challengeCount: 0, score: claimScore, relevance, evidence, logic, impact });
              if (match?.isRapid) recomputePropositionBar(room.name, { record: false }).catch(() => {});
              if (!isOpinionated) {
                const cred = await computeCredibility(user.id, prisma);
                io.to(emitTarget).emit("credibilityUpdate", cred);
              }
              updateUserClaimStats(user.id).catch(() => {});
            } catch (e) {
              console.error("[auto-stake]", e);
            }
          })();
        }

        if (!isImage && !isSpectatorChatMsg) {
          const windowKey = WINDOW_KEY(channelId ?? roomId);
          await redis.lPush(windowKey, JSON.stringify({ role: "human", content, username }));
          await redis.lTrim(windowKey, 0, WINDOW_SIZE - 1);
          const aiDeps = { redis, io, prisma, emitRoom: emitTarget, aiPersona: room.aiPersona ?? undefined, roomName: room.name, channelId: channelId ?? null };
          // No assistant in a match. The poll scanner suggests votes, which
          // mean nothing between two debaters, and an @claude that answers
          // would write either side's argument for them.
          // Nor in a bot match (the opponent already IS an AI, and in a ranked
          // one @claude's answer was saved unattributed and credited to the
          // human by the judge), nor in a DM — where the scanner was reading
          // private conversations, and DMThread can't render an AI reply.
          const isBotRoom = !!(room as any).isBotRoom;
          if (!isOpinionated && !isBotRoom && !isCompetitiveRoom && !room.isDM) scheduleAI(channelId ?? roomId, aiDeps);
          if (!isCompetitiveRoom && !isBotRoom && !room.isDM && /@claude\b/i.test(content)) {
            respondToMention(content, channelId ?? roomId, aiDeps);
          }
          // Notify @mentioned users (excluding @claude handled above). Not from
          // a match: a debater @-ing anyone at all sent them a notification
          // naming the room by its raw id ("#comp-qab12c-xyz12") that dropped
          // them into someone else's round. Nor from a bot room (raw id again).
          const mentionMatches = isCompetitiveRoom || isBotRoom ? null : content.match(/@(\w+)/gi);
          if (mentionMatches) {
            // Capped: one 2,000-character message could otherwise notify
            // hundreds of people, at 30 messages a minute.
            const names = [...new Set(mentionMatches.map((m: string) => m.slice(1).toLowerCase()))]
              .filter((u: string) => u !== "claude" && u !== socketUser.username.toLowerCase())
              .slice(0, 5);
            for (const uname of names) {
              try {
                const target = await prisma.user.findFirst({ where: { username: { equals: uname, mode: "insensitive" } }, select: { id: true } });
                if (!target) continue;
                // Only someone who can see the room. The notification carries
                // 120 characters of the message: "@carol" in a DM sent Carol a
                // slice of a private conversation she isn't in.
                if (room.isDM && target.id !== (room as any).participant1Id && target.id !== (room as any).participant2Id) continue;
                if (room.isPrivate && !(await restUserInRoom(target.id, room))) continue;
                const notif = await (prisma as any).notification.create({
                  data: { userId: target.id, type: "mention", roomId: room.id, roomName: room.name, channelId: channelId ?? null, fromUserId: socketUser.id, fromUsername: socketUser.username, content: content.slice(0, 120) },
                });
                deliverNotification(target.id, notif);
              } catch { /* ignore per-user errors */ }
            }
          }
        }
      } catch (err) {
        console.error("sendMessage error:", err);
      }
    }
  );

  // Only into a room this socket joined (joinRoom checked access) — otherwise
  // anyone could show up "typing…" inside a DM or private room.
  socket.on("typing", ({ roomId }: { roomId: string }) => {
    if (!socket.rooms.has(roomId)) return;
    socket.to(roomId).emit("userTyping", { userId: socketUser.id, username: socketUser.username });
  });

  socket.on("stopTyping", ({ roomId }: { roomId: string }) => {
    if (!socket.rooms.has(roomId)) return;
    socket.to(roomId).emit("userStopTyping", { userId: socketUser.id });
  });

  // ── Invite another user to a room ──────────────────────────────────────────
  socket.on("sendInvite", async ({ targetUsername, roomName }: { targetUsername: string; roomName: string }) => {
    try {
      // Every ack echoes targetUsername so the client can match it to the right
      // pending invite — otherwise a burst of invites all resolve on the first ack.
      const target = await prisma.user.findUnique({ where: { username: targetUsername }, select: { id: true } });
      if (!target) { socket.emit("inviteError", { targetUsername, message: "User not found." }); return; }
      if (target.id === socketUser.id) { socket.emit("inviteError", { targetUsername, message: "You can't invite yourself." }); return; }
      const room = await prisma.room.findUnique({ where: { name: roomName } });
      if (!room) { socket.emit("inviteError", { targetUsername, message: "Room not found." }); return; }
      // A match is between the people already in it, and accepting an invite
      // makes you a member — of someone else's round.
      if (isMatchRoomName(room.name) || room.name.startsWith("arena-")) {
        socket.emit("inviteError", { targetUsername, message: "You can't invite people into a match." });
        return;
      }
      // Only someone admitted to the room may invite others to it — otherwise an
      // outsider could spam invites referencing a room (including a private one)
      // they have no part in. Public rooms stay invitable by anyone in them.
      if (!(await userMayAccessRoom(socketUser.id, socket.rooms, room as any))) {
        socket.emit("inviteError", { targetUsername, message: "You don't have access to this room." });
        return;
      }
      const alreadyMember = await prisma.roomMember.findUnique({ where: { userId_roomId: { userId: target.id, roomId: room.id } } });
      if (alreadyMember) { socket.emit("inviteError", { targetUsername, message: "That user is already in this room." }); return; }
      const pending = await (prisma as any).notification.findFirst({ where: { userId: target.id, type: "invite", roomId: room.id, resolved: false } });
      if (pending) { socket.emit("inviteError", { targetUsername, message: "Invite already sent." }); return; }
      const notif = await (prisma as any).notification.create({
        data: { userId: target.id, type: "invite", roomId: room.id, roomName: room.name, fromUserId: socketUser.id, fromUsername: socketUser.username },
      });
      deliverNotification(target.id, notif);
      socket.emit("inviteSent", { targetUsername, ok: true });
    } catch (err) {
      console.error("[sendInvite]", err);
      socket.emit("inviteError", { targetUsername, message: "Couldn't send the invite." });
    }
  });

  // ── Accept or decline an invite ────────────────────────────────────────────
  socket.on("respondInvite", async ({ notifId, accepted }: { notifId: string; accepted: boolean }) => {
    try {
      const notif = await (prisma as any).notification.findUnique({ where: { id: notifId } });
      // Only an open invite admits you. Any notification of yours carrying a
      // roomId used to: "accept" a MENTION from a private room and you were made
      // a member — readable over REST without the password; replay an invite
      // already used and a kicked user was back in.
      if (!notif || notif.userId !== socketUser.id || notif.type !== "invite" || notif.resolved) return;
      await (prisma as any).notification.update({ where: { id: notifId }, data: { resolved: true, accepted, read: true } });
      if (accepted && notif.roomId) {
        const room = await prisma.room.findUnique({ where: { id: notif.roomId } });
        if (room) {
          // An invite doesn't add a seat to a full room.
          if (!(await admitToRoom(socketUser.id, room))) { socket.emit("error", { message: ROOM_FULL }); return; }
          socket.emit("inviteAccepted", { roomName: room.name, isDM: room.isDM });
        }
      }
    } catch (err) {
      console.error("[respondInvite]", err);
    }
  });

  // ── Reactions ──────────────────────────────────────────────────────────────
  socket.on("addReaction", async ({ messageId, emoji, roomName, channelId }: { messageId: string; emoji: string; roomName: string; channelId?: string | null }) => {
    const ALLOWED = ["👍","👎","❤️","😂","🔥","🤔"];
    if (!ALLOWED.includes(emoji)) return;
    try {
      // The room comes from the message, not the payload. This had no access
      // check and broadcast to whatever roomName it was handed, so anyone could
      // react in a private room or DM they weren't in, or push reaction events
      // into any room. And nobody reacts inside a Rapid round: the two debaters
      // are scored by the bar, and a spectator's 👎 on one side is heckling.
      const msg = await prisma.message.findUnique({ where: { id: messageId }, select: { roomId: true, channelId: true } });
      if (!msg) return;
      const rxRoom = await prisma.room.findUnique({ where: { id: msg.roomId } });
      if (!rxRoom || !(await userMayAccessRoom(socketUser.id, socket.rooms, rxRoom as any))) return;
      if (isMatchRoomName(rxRoom.name)) {
        const rxMatch = await matchContext(rxRoom.id);
        if (rxMatch?.isRapid || (rxMatch && !rxMatch.participants.includes(socketUser.id))) return;
      }
      roomName = rxRoom.name;
      channelId = msg.channelId;
      const existing = await prisma.$queryRawUnsafe<any[]>(
        `SELECT id FROM "Reaction" WHERE "messageId" = $1 AND "userId" = $2 AND "emoji" = $3`,
        messageId, socketUser.id, emoji
      );
      if (existing.length > 0) {
        await prisma.$executeRawUnsafe(
          `DELETE FROM "Reaction" WHERE "messageId" = $1 AND "userId" = $2 AND "emoji" = $3`,
          messageId, socketUser.id, emoji
        );
      } else {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "Reaction" ("id","messageId","userId","username","emoji","createdAt") VALUES (gen_random_uuid()::text,$1,$2,$3,$4,NOW()) ON CONFLICT ("messageId","userId","emoji") DO NOTHING`,
          messageId, socketUser.id, socketUser.username, emoji
        );
      }
      const reactions = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "id","userId","username","emoji" FROM "Reaction" WHERE "messageId" = $1`,
        messageId
      );
      const target = channelId ? `channel:${channelId}` : roomName;
      io.to(target).emit("reactionsUpdate", { messageId, reactions });
    } catch (err) {
      console.error("[addReaction]", err);
    }
  });

  // ── Edit message ───────────────────────────────────────────────────────────
  socket.on("editMessage", async ({ messageId, content, roomName, channelId }: { messageId: string; content: string; roomName: string; channelId?: string | null }) => {
    const trimmed = content?.trim().slice(0, 2000);
    if (!trimmed) return;
    // The same filter sendMessage applies — otherwise post something harmless,
    // then edit a slur into it.
    if (containsSlur(trimmed)) {
      socket.emit("error", { message: "Message contains prohibited language and was not saved." });
      return;
    }
    try {
      const msg = await prisma.message.findUnique({ where: { id: messageId } });
      if (!msg || msg.userId !== socketUser.id) return;
      // deletedAt is a raw column Prisma doesn't return, so `msg.deletedAt` was
      // always undefined and a deleted message could be edited back to life.
      if (await isMessageDeleted(messageId)) return;
      // Broadcast where the message lives, not where the payload says.
      roomName = (await prisma.room.findUnique({ where: { id: msg.roomId }, select: { name: true } }))?.name ?? roomName;
      channelId = msg.channelId;
      // A muted user (or a non-moderator while the room is locked) can't broadcast
      // fresh content by editing an existing message either.
      const emRoom = await prisma.room.findUnique({ where: { id: msg.roomId }, select: { id: true, name: true, creatorId: true, isDM: true } });
      if (emRoom && await moderationBlocksContent(emRoom.name, emRoom, socketUser.id)) return;
      // In a match, what you said is what was scored. Editing rewrote the words
      // and kept the verdict, so a message could be judged, then changed.
      if (emRoom && isMatchRoomName(emRoom.name)) {
        socket.emit("error", { message: "Messages in a match can't be edited." });
        return;
      }
      await prisma.$executeRawUnsafe(
        `UPDATE "Message" SET "content" = $1, "editedAt" = NOW() WHERE "id" = $2`,
        trimmed, messageId
      );
      const target = channelId ? `channel:${channelId}` : roomName;
      io.to(target).emit("messageEdited", { messageId, content: trimmed, editedAt: new Date().toISOString() });
    } catch (err) {
      console.error("[editMessage]", err);
    }
  });

  // ── Delete message ─────────────────────────────────────────────────────────
  socket.on("deleteMessage", async ({ messageId, roomName, channelId }: { messageId: string; roomName: string; channelId?: string | null }) => {
    try {
      const msg = await prisma.message.findUnique({ where: { id: messageId } });
      if (!msg) return;
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      const isAdmin = requestingUser?.isAdmin ?? false;
      const delRoom = await prisma.room.findUnique({ where: { id: msg.roomId }, select: { id: true, name: true, creatorId: true } });
      if (msg.userId !== socketUser.id && !isAdmin) {
        // Not the author and not a global admin — allow only if the caller can
        // moderate this room, so owners and moderators can remove others' messages.
        if (!delRoom || !(await canModerateRoom(socketUser.id, delRoom, isAdmin))) return;
      }
      // A debater can't take back what they said mid-match; an admin can still
      // remove something abusive.
      if (delRoom && isMatchRoomName(delRoom.name) && !isAdmin) {
        socket.emit("error", { message: "Messages in a match can't be deleted." });
        return;
      }
      await prisma.$executeRawUnsafe(`UPDATE "Message" SET "deletedAt" = NOW() WHERE "id" = $1`, messageId);
      // Broadcast where the message lives, not where the payload says.
      const target = msg.channelId ? `channel:${msg.channelId}` : delRoom?.name ?? roomName;
      io.to(target).emit("messageDeleted", { messageId });
    } catch (err) {
      console.error("[deleteMessage]", err);
    }
  });

  socket.on("summarize", async ({ roomId, since, channelId }: { roomId: string; since: string | null; channelId: string | null }) => {
    try {
      // Membership gate: summarize takes roomId straight from the payload and runs a
      // paid AI summarization, so without this any socket could summarize any room.
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) { socket.emit("summarizeDone"); return; }
      if (!(await userMayAccessRoom(socketUser.id, socket.rooms, room as any))) {
        socket.emit("error", { message: "You don't have access to this room." });
        socket.emit("summarizeDone");
        return;
      }
      // Not mid-Rapid: a private AI digest of the round is an assistant for one
      // side. The client doesn't offer it there; this is for a crafted emit.
      // Nor in any match: a private AI digest mid-match is an assistant for one
      // side, in Battle Grounds, team and tournament matches as much as Rapid.
      if (isMatchRoomName(roomId)) { socket.emit("summarizeDone"); return; }
      await summarizeConversation({ roomId, redis, io, prisma, since, channelId: channelId ?? null, socketId: socket.id });
    } catch (err) {
      console.error("[summarize]", err);
    } finally {
      socket.emit("summarizeDone");
    }
  });

  socket.on("createPoll", async ({ roomId, channelId, question, options }: {
    roomId: string; channelId?: string | null; question: string; options: string[];
  }) => {
    const userId = socketUser.id;
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      // Polls are a group-room feature; a match has nothing to vote on.
      if (isMatchRoomName(room.name)) return;
      // Don't let an outsider inject polls into a DM or private room they were
      // never admitted to. (Combined with the closePoll owner gate, this also
      // shuts the door on priming the "Should this debate be structured?" poll
      // in a room you have no part in.)
      if (!(await userMayAccessRoom(userId, socket.rooms, room as any))) return;
      // And into one of this room's channels. A poll stored against another
      // room's channel showed up in that channel's panel and broadcast there;
      // closed by its creator as "Should this debate be structured?", it
      // switched that channel's mode.
      if (channelId && !(await channelInRoom(channelId, room.id))) return;
      if (await isFishbowlSpectator(userId, room)) { socket.emit("error", { message: SPECTATOR_WATCHES }); return; }
      const poll = await (prisma as any).poll.create({
        data: { roomId: room.id, channelId: channelId ?? null, question: question.trim().slice(0, 200), options: options.map((o: string) => o.trim().slice(0, 100)).filter(Boolean).slice(0, 4), createdBy: userId },
        include: { votes: true },
      });
      const emitTarget = channelId ? `channel:${channelId}` : roomId;
      io.to(emitTarget).emit("pollCreated", poll);
    } catch (err) {
      console.error("[createPoll]", err);
    }
  });

  socket.on("votePoll", async ({ pollId, option }: { pollId: string; option: string }) => {
    const userId = socketUser.id;   // never the payload — that would be voting as anyone
    try {
      // Resolve the poll's room and gate on access BEFORE recording the vote.
      // pollIds leak in pollCreated/pollUpdated broadcasts, so without this an
      // outsider could stuff the ballot of a DM/private room's poll — including
      // the "Should this debate be structured?" vote that closePoll tallies.
      const target = await (prisma as any).poll.findUnique({ where: { id: pollId } });
      if (!target) return;
      // A closed poll is final — otherwise its tallies keep shifting on everyone's
      // screen (and the governance "structured?" poll appears to change post-close).
      if (target.closedAt) { socket.emit("error", { message: "This poll is closed." }); return; }
      const room = await prisma.room.findUnique({ where: { id: target.roomId } });
      if (!room || !(await userMayAccessRoom(userId, socket.rooms, room as any))) return;
      // One of the poll's own options. Any string was stored and tallied — and
      // closePoll's "structured?" tally reads these.
      if (typeof option !== "string" || !Array.isArray(target.options) || !target.options.includes(option)) return;
      if (await isFishbowlSpectator(userId, room)) { socket.emit("error", { message: SPECTATOR_WATCHES }); return; }
      await (prisma as any).pollVote.upsert({
        where: { pollId_userId: { pollId, userId } },
        update: { option },
        create: { pollId, userId, option },
      });
      const poll = await (prisma as any).poll.findUnique({ where: { id: pollId }, include: { votes: true } });
      if (!poll) return;
      const emitTarget = poll.channelId ? `channel:${poll.channelId}` : room.name;
      io.to(emitTarget).emit("pollUpdated", poll);
    } catch (err) {
      console.error("[votePoll]", err);
    }
  });

  socket.on("closePoll", async ({ pollId }: { pollId: string }) => {
    // From the verified socket. The permission check below compares this
    // against the poll's creator and the room's — reading it from the payload
    // meant claiming to be the creator WAS being the creator.
    const userId = socketUser.id;
    try {
      const poll = await (prisma as any).poll.findUnique({ where: { id: pollId } });
      if (!poll) return;
      const room = await prisma.room.findUnique({ where: { id: poll.roomId } });
      const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
      // Poll creator, or anyone who can moderate the room (creator / admin / moderator).
      const callerModerates = !!room && await canModerateRoom(userId, room, requestingUser?.isAdmin ?? false);
      if (poll.createdBy !== userId && !callerModerates) return;
      const updated = await (prisma as any).poll.update({
        where: { id: pollId },
        data: { closedAt: new Date() },
        include: { votes: true },
      });
      const emitTarget = poll.channelId ? `channel:${poll.channelId}` : room?.name ?? poll.roomId;
      io.to(emitTarget).emit("pollUpdated", updated);

      // Auto-apply debate mode when the structured debate vote closes — but ONLY
      // when the room owner (or an admin) is the one closing it. Anyone can mint a
      // poll with this exact title via `createPoll` and, as its creator, close it
      // (the check above lets a poll's creator close it). Without this guard that
      // is a backdoor around `setDebateMode`'s ownership check: a non-owner could
      // flip any Common Grounds debate between structured and open at will.
      // Sub-debates are never structured (they use FOR/AGAINST positions, not the
      // room's stances), so the governance poll doesn't apply to them.
      let pollChannelIsSub = false;
      if (poll.channelId) {
        try {
          const pc = await (prisma as any).channel.findUnique({ where: { id: poll.channelId }, select: { isSubDebate: true } });
          pollChannelIsSub = !!(pc as any)?.isSubDebate;
        } catch { /* ignore */ }
      }
      if (room && poll.question === "Should this debate be structured?" && callerModerates && !pollChannelIsSub) {
        const voteCounts: Record<string, number> = {};
        for (const v of updated.votes) voteCounts[v.option] = (voteCounts[v.option] ?? 0) + 1;
        const winner = poll.options.reduce((a: string, b: string) => (voteCounts[b] ?? 0) > (voteCounts[a] ?? 0) ? b : a, poll.options[0]);
        const mode = winner === "Structured" ? "structured" : "open";
        // The vote decides THIS channel's mode (the poll's channel), as an explicit
        // per-channel choice that later room-default changes won't override.
        const arena = poll.channelId ?? room.name;
        const turn: DebateTurnState = { ...(mode === "structured" ? structuredTurn(await getRoomStances(room.name)) : openTurn()), explicit: true };
        setArenaTurn(room.name, arena, turn);
        channelExplicitMode.add(arena);
        io.to(emitTarget).emit("debateTurnUpdate", { ...turn, channelId: arena });
      }
    } catch (err) {
      console.error("[closePoll]", err);
    }
  });

  socket.on("stakeClaim", async ({ messageId, roomId, channelId }: {
    messageId: string; roomId: string; channelId?: string | null;
  }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      // You stake your own words. This took the claimant from the socket but
      // the text from the payload, so anyone could stake someone else's message
      // — with whatever text they liked — as their own claim.
      const msg = await prisma.message.findUnique({ where: { id: messageId } });
      if (!msg || msg.roomId !== room.id || msg.userId !== socketUser.id || (await isMessageDeleted(messageId))) return;
      const text = msg.content;
      // The claim lives where the message does. The payload's channel was
      // stored and broadcast to instead, pushing the claim into any channel.
      channelId = msg.channelId;
      // A muted user, or a non-moderator in a locked room, can't stake a claim —
      // it broadcasts their text and triggers a paid evaluation.
      if (await moderationBlocksContent(roomId, room as any, socketUser.id)) return;
      let isClaimOpinionated = !!(room as any).isOpinionated;
      if (!isClaimOpinionated && channelId) {
        try {
          const ch = await (prisma as any).channel.findUnique({ where: { id: channelId } });
          isClaimOpinionated = !!(ch as any)?.isOpinionated;
        } catch { /* ignore */ }
      }

      // Prevent duplicate claims on the same message — under a lock, since
      // Claim.messageId isn't unique: a burst of stakes all passed the lookup,
      // each minting a claim (skewing the per-claimant averages the bar reads)
      // and each paying for an evaluation.
      const staked = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `stake:${messageId}`);
        const existing = await (tx as any).claim.findFirst({ where: { messageId } });
        if (existing) return { existing, claim: null };
        const claim = await (tx as any).claim.create({
          data: { messageId, roomId: room.id, channelId: channelId ?? null, claimantId: socketUser.id, text: text.slice(0, 500), status: "PENDING" },
        });
        return { existing: null, claim };
      });
      if (staked.existing) { socket.emit("claimStaked", { claimId: staked.existing.id, messageId, status: staked.existing.status, claimantId: staked.existing.claimantId, challengeCount: 0 }); return; }
      const claim = staked.claim;

      const emitTarget = channelId ? `channel:${channelId}` : roomId;
      io.to(emitTarget).emit("claimStaked", { claimId: claim.id, messageId, status: "PENDING", claimantId: socketUser.id, challengeCount: 0 });

      // Evaluate asynchronously
      try {
        const match = isMatchRoomName(room.name) ? await matchContext(room.id) : null;
        const proposition = (room as any).proposition ?? match?.topic ?? null;
        const context = await priorContext(room.id, msg.channelId, msg.createdAt);
        const { verdict, reasoning, relevance, evidence, logic, impact, score: claimScore } = await evaluateClaim(text, context, proposition);
        await (prisma as any).claim.update({
          where: { id: claim.id },
          data: { status: verdict, verdict: reasoning, relevance, updatedAt: new Date() },
        });
        await prisma.$executeRawUnsafe(`UPDATE "Claim" SET evidence=$1,logic=$2,impact=$3,score=$4 WHERE id=$5`, evidence, logic, impact, claimScore, claim.id);
        io.to(emitTarget).emit("claimVerdict", { claimId: claim.id, messageId, status: verdict, reasoning, claimantId: socketUser.id, challengeCount: 0, score: claimScore, relevance, evidence, logic, impact });
        if (match?.isRapid) recomputePropositionBar(room.name, { record: false }).catch(() => {});
        if (!isClaimOpinionated) {
          const cred = await computeCredibility(socketUser.id, prisma);
          io.to(emitTarget).emit("credibilityUpdate", cred);
        }
        updateUserClaimStats(socketUser.id).catch(() => {});
      } catch (e) {
        console.error("[stakeClaim] evaluation error:", e);
      }
    } catch (err) {
      console.error("[stakeClaim]", err);
    }
  });

  socket.on("challengeClaim", async ({ claimId, roomId, channelId }: {
    claimId: string; roomId: string; channelId?: string | null;
  }) => {
    try {
      const claim = await (prisma as any).claim.findUnique({ where: { id: claimId }, include: { message: true } });
      if (!claim || claim.status === "PENDING") return;

      // You can't challenge your own claim, and a second challenge from the same
      // user shouldn't inflate the count or burn another paid re-evaluation — the
      // count is meant to signal how contested a claim is across DISTINCT people.
      if (claim.claimantId === socketUser.id) {
        socket.emit("error", { message: "You can't challenge your own claim." });
        return;
      }
      const claimRoom = await prisma.room.findUnique({ where: { id: claim.roomId } });
      // The claim's own room, and only if you may be in it: a private room's
      // claim id was enough to pay for a re-judgement of its verdict.
      if (!claimRoom || !(await userMayAccessRoom(socketUser.id, socket.rooms, claimRoom as any))) return;
      // In a match only the debaters can contest what's said. A spectator's
      // challenge re-runs the judge on one side's claim — a vote on the outcome.
      const match = isMatchRoomName(claimRoom.name) ? await matchContext(claimRoom.id) : null;
      if (match && match.participants.length && !match.participants.includes(socketUser.id)) return;
      // The same in a fishbowl: the seated debate is the debaters' to contest.
      if (await isFishbowlSpectator(socketUser.id, claimRoom)) { socket.emit("error", { message: SPECTATOR_WATCHES }); return; }

      // Broadcast where the claim lives — the payload's target let the verdict
      // (and its reasoning, i.e. the claim's content) be sent into any room.
      const emitTarget = claim.channelId ? `channel:${claim.channelId}` : claimRoom.name;
      // Check-then-insert under a lock on (claim, challenger). Unlocked, two
      // challenges sent together both saw "not yet challenged" and both landed
      // — a double-click was still two re-judgements.
      const fresh = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `challenge:${claimId}:${socketUser.id}`);
        const prior = await (tx as any).claimChallenge.findFirst({ where: { claimId, challengerId: socketUser.id } });
        if (prior) return false;
        await (tx as any).claimChallenge.create({ data: { claimId, challengerId: socketUser.id } });
        return true;
      });
      if (!fresh) {
        const count = await (prisma as any).claimChallenge.count({ where: { claimId } });
        socket.emit("claimVerdict", {
          claimId, messageId: claim.messageId, status: claim.status, reasoning: claim.verdict,
          claimantId: claim.claimantId, challengeCount: count,
          score: Number(claim.score ?? 0), relevance: claim.relevance,
          evidence: claim.evidence, logic: claim.logic, impact: claim.impact,
        });
        return;
      }

      const challenges = await (prisma as any).claimChallenge.findMany({ where: { claimId } });

      // The first few challenges re-judge the claim "with fresh eyes"; past that
      // the verdict has stabilised and re-running the model on identical text just
      // burns calls. Record the challenge and bump the count, but reuse the
      // existing verdict.
      const REEVAL_CAP = 3;
      if (challenges.length > REEVAL_CAP) {
        io.to(emitTarget).emit("claimVerdict", {
          claimId, messageId: claim.messageId, status: claim.status, reasoning: claim.verdict,
          claimantId: claim.claimantId, challengeCount: challenges.length,
          score: Number(claim.score ?? 0), relevance: claim.relevance,
          evidence: claim.evidence, logic: claim.logic, impact: claim.impact,
        });
        return;
      }

      // Re-evaluate with fresh eyes — but with the same conversation the first
      // judgement had. This replaced the context with a note that the claim was
      // challenged, so a rebuttal was re-judged as if nobody had said anything
      // before it.
      try {
        const proposition = (claimRoom as any).proposition ?? match?.topic ?? null;
        const context = await priorContext(claim.roomId, claim.message?.channelId ?? null, claim.message?.createdAt ?? new Date());
        const { verdict, reasoning, relevance, evidence, logic, impact, score: claimScore } = await evaluateClaim(
          claim.text,
          `${context}\n\n(This claim has been challenged ${challenges.length} time(s). Be extra rigorous.)`,
          proposition,
        );
        await (prisma as any).claim.update({
          where: { id: claimId },
          data: { status: verdict, verdict: reasoning, relevance, updatedAt: new Date() },
        });
        await prisma.$executeRawUnsafe(`UPDATE "Claim" SET evidence=$1,logic=$2,impact=$3,score=$4 WHERE id=$5`, evidence, logic, impact, claimScore, claimId);
        const cred = await computeCredibility(claim.claimantId, prisma);
        io.to(emitTarget).emit("claimVerdict", { claimId, messageId: claim.messageId, status: verdict, reasoning, claimantId: claim.claimantId, challengeCount: challenges.length, score: claimScore, relevance, evidence, logic, impact });
        io.to(emitTarget).emit("credibilityUpdate", cred);
        updateUserClaimStats(claim.claimantId).catch(() => {});
        if (match?.isRapid) recomputePropositionBar(claimRoom.name, { record: false }).catch(() => {});
      } catch (e) {
        console.error("[challengeClaim] evaluation error:", e);
      }
    } catch (err) {
      console.error("[challengeClaim]", err);
    }
  });

  socket.on("setPosition", async ({ roomId, position, channelId }: { roomId: string; position: string; channelId?: string }) => {
    if (!position?.trim()) return;
    // A stance is a short label (FOR / AGAINST / a room's own stances, max 6 of
    // them) — not up to a megabyte stored and broadcast to the room.
    if (position.length > 60) return;
    // In a match your side was dealt by the pairing; a self-chosen position tag
    // beside it would contradict it.
    if (roomId && isMatchRoomName(roomId)) return;
    try {
      // Only in a room you're in (joinRoom gated it), and only in one of its
      // channels: a position set on any channel id took over that channel's
      // structured debate — arenaPositions then reads only the channel map.
      if (!roomId || !socket.rooms.has(roomId)) return;
      const posRoom = await prisma.room.findUnique({ where: { name: roomId }, select: { id: true } });
      if (channelId && (!posRoom || !(await channelInRoom(channelId, posRoom.id)))) return;
      if (await isFishbowlSpectator(socketUser.id, posRoom)) {
        socket.emit("error", { message: SPECTATOR_WATCHES }); return;
      }
      if (channelId) {
        if (!channelPositions.has(channelId)) channelPositions.set(channelId, new Map());
        channelPositions.get(channelId)!.set(socketUser.id, { userId: socketUser.id, username: socketUser.username, position });
        // Persist so the sub-debate stance survives a restart.
        try {
          await prisma.$executeRawUnsafe(
            `INSERT INTO "ChannelPosition" ("id", "userId", "channelId", "position", "updatedAt")
             VALUES (gen_random_uuid()::text, $1, $2, $3, NOW())
             ON CONFLICT ("userId", "channelId") DO UPDATE SET "position" = $3, "updatedAt" = NOW()`,
            socketUser.id, channelId, position,
          );
        } catch { /* table may not exist yet */ }
        io.to(`channel:${channelId}`).emit("positionUpdate", { userId: socketUser.id, username: socketUser.username, position, channelId });
      } else {
        // Look up room for cooldown check and DB upsert
        let room: any = null;
        try { room = await prisma.room.findUnique({ where: { name: roomId } }); } catch { /* ignore */ }
        let cooldownSecs = 0;
        if (room) {
          try {
            const coolRow = await prisma.$queryRawUnsafe<{ stanceCooldown: number | null }[]>(
              `SELECT "stanceCooldown" FROM "Room" WHERE "id" = $1`, room.id
            );
            cooldownSecs = coolRow[0]?.stanceCooldown ?? 0;
          } catch { /* stanceCooldown column may not exist yet */ }
        }
        if (cooldownSecs > 0) {
          try {
            const lastSwitchRaw = await redis.get(`stance:cooldown:${roomId}:${socketUser.id}`);
            if (lastSwitchRaw) {
              const elapsed = (Date.now() - parseInt(lastSwitchRaw)) / 1000;
              if (elapsed < cooldownSecs) {
                const remaining = Math.ceil(cooldownSecs - elapsed);
                socket.emit("error", { message: `You can't switch stances for another ${remaining}s.` });
                return;
              }
            }
          } catch { /* redis unavailable — skip cooldown check */ }
        }
        if (!debatePositions.has(roomId)) debatePositions.set(roomId, new Map());
        debatePositions.get(roomId)!.set(socketUser.id, { userId: socketUser.id, username: socketUser.username, position });
        if (room) {
          try {
            await prisma.$executeRawUnsafe(
              `INSERT INTO "UserPosition" ("id", "userId", "roomId", "position", "updatedAt", "createdAt")
               VALUES (gen_random_uuid()::text, $1, $2, $3, NOW(), NOW())
               ON CONFLICT ("userId", "roomId") DO UPDATE SET "position" = $3, "updatedAt" = NOW()`,
              socketUser.id, room.id, position
            );
          } catch { /* ignore */ }
        }
        if (cooldownSecs > 0) {
          try { await redis.set(`stance:cooldown:${roomId}:${socketUser.id}`, Date.now().toString(), { EX: cooldownSecs + 60 }); } catch { /* ignore */ }
        }
        io.to(roomId).emit("positionUpdate", { userId: socketUser.id, username: socketUser.username, position });
      }
    } catch (err) {
      console.error("[setPosition]", err);
    }
  });

  // Per-CHANNEL debate mode. Sets just the given channel's turn state and pins it as
  // an explicit override so later room-default changes leave it alone.
  socket.on("setDebateMode", async ({ roomId, mode, channelId }: { roomId: string; mode: "open" | "structured"; channelId?: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (!(await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false))) {
        socket.emit("error", { message: "Only moderators can change debate mode." });
        return;
      }
      // A match runs on its own rules. Turn-taking switched on in one froze
      // both debaters at "Claim the floor" (they can't take positions in a
      // match), and a Battle Grounds challenger is its room's creator.
      if (isMatchRoomName(room.name) || room.name.startsWith("arena-")) return;
      if (channelId && !(await channelInRoom(channelId, room.id))) return;
      const arena = channelId ?? roomId;
      // Sub-debates (and side channels) are free chat only — their FOR/AGAINST
      // positions don't match the room's structured stances. Ignore attempts to structure them.
      if (channelId) {
        try {
          const ch = await (prisma as any).channel.findUnique({ where: { id: channelId }, select: { isSubDebate: true, isSidebar: true, isSpectatorChat: true } });
          if ((ch as any)?.isSubDebate || (ch as any)?.isSidebar || (ch as any)?.isSpectatorChat) return;
        } catch { /* ignore */ }
      }
      const turn: DebateTurnState = { ...(mode === "structured" ? structuredTurn(await getRoomStances(roomId)) : openTurn()), explicit: true };
      setArenaTurn(roomId, arena, turn);
      channelExplicitMode.add(arena);
      const target = channelId ? `channel:${channelId}` : roomId;
      io.to(target).emit("debateTurnUpdate", { ...turn, channelId: arena });
    } catch (err) {
      console.error("[setDebateMode]", err);
    }
  });

  // Room-level DEFAULT debate mode. Seeds new channels and re-applies to the room's
  // channels that have no explicit per-channel override.
  socket.on("setRoomDefaultMode", async ({ roomId, mode }: { roomId: string; mode: "open" | "structured" }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (!(await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false))) {
        socket.emit("error", { message: "Only moderators can change the default debate mode." });
        return;
      }
      if (isMatchRoomName(room.name)) return;   // a match's rules aren't the creator's to change
      // Read the room's CURRENT default (hydrating from redis if not in memory) BEFORE
      // changing it. The per-channel loop must compare each channel against its real
      // current mode; if we set the new default first, getArenaTurn would materialize a
      // previously-open channel to the new "structured" and the "already in target
      // mode" skip below would suppress its broadcast — silently desyncing viewers.
      if (!roomDefaultMode.has(roomId)) {
        try { const m = await redis.get(`debate:default:${roomId}`); if (m === "structured" || m === "open") roomDefaultMode.set(roomId, m); } catch { /* ignore */ }
      }
      const oldMode = roomDefaultMode.get(roomId) ?? "open";
      io.to(roomId).emit("roomDefaultMode", { roomId, mode });   // panel display
      const commitDefault = () => {
        roomDefaultMode.set(roomId, mode);
        redis.set(`debate:default:${roomId}`, mode, { EX: 86400 * 30 }).catch(() => {});
      };
      if (oldMode === mode) { commitDefault(); return; }   // unchanged — don't disturb any live debate
      // Flip every channel still following the default (no explicit override, and not
      // already in the target mode — so live debates aren't reset needlessly). The loop
      // runs while roomDefaultMode still holds oldMode, so getArenaTurn reports each
      // channel's true current mode; the new default is committed after the loop.
      const stances = mode === "structured" ? await getRoomStances(roomId) : [];
      let channels: any[] = [];
      try { channels = await (prisma as any).channel.findMany({ where: { roomId: room.id } }); } catch { /* ignore */ }
      for (const ch of channels) {
        if ((ch as any).isSidebar || (ch as any).isSpectatorChat || (ch as any).isSubDebate) continue;
        // Restore the channel's turn first — this rehydrates its explicit-override flag
        // after a restart, so a deliberately-diverged channel isn't clobbered.
        const cur = await getArenaTurn(roomId, ch.id);
        if (channelExplicitMode.has(ch.id)) continue;   // individually set — leave alone
        if (cur.mode === mode) continue;                // already in target mode — keep live state
        const turn: DebateTurnState = mode === "structured" ? structuredTurn(stances) : openTurn();
        setArenaTurn(roomId, ch.id, turn);
        io.to(`channel:${ch.id}`).emit("debateTurnUpdate", { ...turn, channelId: ch.id });
      }
      commitDefault();
    } catch (err) {
      console.error("[setRoomDefaultMode]", err);
    }
  });

  socket.on("setStances", async ({ roomId, stances }: { roomId: string; stances: string[] }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room) return;
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (!(await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false))) return;
      if (isMatchRoomName(room.name)) return;   // a match's sides were dealt by the pairing
      const validStances = stances.map(s => s.trim()).filter(Boolean).slice(0, 6);
      await prisma.$executeRawUnsafe(
        `UPDATE "Room" SET "stances" = $1 WHERE "id" = $2`,
        JSON.stringify(validStances), room.id
      );
      io.to(roomId).emit("stancesUpdated", validStances);
      resyncStructuredStances(roomId, validStances);
    } catch (err) {
      console.error("[setStances]", err);
    }
  });

  socket.on("claimFloor", async ({ roomId, channelId }: { roomId: string; channelId?: string }) => {
    try {
      // You take the floor in a room you're in (joinRoom gated your entry), in
      // one of ITS channels — not any channel id you can name.
      if (!socket.rooms.has(roomId)) return;
      const floorRoom = await prisma.room.findUnique({ where: { name: roomId }, select: { id: true } });
      if (channelId && (!floorRoom || !(await channelInRoom(channelId, floorRoom.id)))) return;
      // A spectator can't speak, so holding the floor would only stall the side.
      if (await isFishbowlSpectator(socketUser.id, floorRoom)) {
        socket.emit("error", { message: SPECTATOR_WATCHES }); return;
      }
      const arena = channelId ?? roomId;
      const turn = debateTurns.get(arena);
      if (!turn || turn.mode !== "structured") return;
      if (turn.currentSpeakerId) return; // already claimed
      const pos = arenaPositions(roomId, arena);
      const userPos = pos?.get(socketUser.id)?.position;
      if (userPos !== turn.currentSide) {
        socket.emit("error", { message: `Only a ${turn.currentSide} participant can claim the floor now.` });
        return;
      }
      const newTurn: DebateTurnState = { ...turn, currentSpeakerId: socketUser.id, currentSpeakerName: socketUser.username };
      // Set directly (not setArenaTurn) so an in-progress pass vote survives a claim.
      debateTurns.set(arena, newTurn);
      arenaRoom.set(arena, roomId);
      persistTurn(arena, newTurn);
      const target = channelId ? `channel:${channelId}` : roomId;
      io.to(target).emit("debateTurnUpdate", { ...newTurn, channelId: arena });
    } catch (err) {
      console.error("[claimFloor]", err);
    }
  });

  socket.on("passTurn", async ({ roomId, channelId }: { roomId: string; channelId?: string }) => {
    try {
      // As claimFloor: a room you're in, and one of its channels. The owner of
      // an empty room could otherwise skip turns in any channel anywhere.
      if (!socket.rooms.has(roomId)) return;
      if (channelId) {
        const r = await prisma.room.findUnique({ where: { name: roomId }, select: { id: true } });
        if (!r || !(await channelInRoom(channelId, r.id))) return;
      }
      const arena = channelId ?? roomId;
      const turn = debateTurns.get(arena);
      if (!turn || turn.mode !== "structured") return;
      const target = channelId ? `channel:${channelId}` : roomId;

      const advance = () => {
        const newTurn: DebateTurnState = { mode: "structured", currentSide: nextStance(turn.currentSide, turn.stances), currentSpeakerId: null, currentSpeakerName: null, turnNumber: turn.turnNumber + 1, stances: turn.stances, explicit: turn.explicit };
        setArenaTurn(roomId, arena, newTurn);
        io.to(target).emit("debateTurnUpdate", { ...newTurn, channelId: arena });
      };

      const roomPresence = presence.get(roomId);
      const uniqueUsers = roomPresence ? new Set(Array.from(roomPresence.values()).map(m => m.userId)) : new Set();
      const multiUser = uniqueUsers.size > 1;

      // Solo practice — owner/admin/current speaker passes immediately (no side to
      // gather a majority from).
      if (!multiUser) {
        const room = await prisma.room.findUnique({ where: { name: roomId } });
        const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
        const canPass = turn.currentSpeakerId === socketUser.id
          || (!!room && await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false));
        if (canPass) advance();
        return;
      }

      const pos = arenaPositions(roomId, arena);
      // A fishbowl spectator has no side to vote for, whatever position they
      // held before losing their seat; a spectating moderator can still force
      // the turn below.
      const passRoom = await prisma.room.findUnique({ where: { name: roomId }, select: { id: true } });
      const spectating = await isFishbowlSpectator(socketUser.id, passRoom);
      const userSide = spectating ? undefined : pos?.get(socketUser.id)?.position;

      // On the current side → this is a VOTE. The side passes only by majority, so
      // a single debater (even the room owner, when they're debating this side)
      // can't throw away the side's turn. The pass button toggles their vote.
      if (userSide === turn.currentSide) {
        let votes = passTurnVotes.get(arena);
        if (!votes) { votes = new Set(); passTurnVotes.set(arena, votes); }
        if (votes.has(socketUser.id)) votes.delete(socketUser.id);
        else votes.add(socketUser.id);

        // Count only votes from members still present on the current side, and
        // prune stale ones so the store can't leak or over-count after a leave.
        const sideMembers = presentSideMembers(roomId, arena, turn.currentSide);
        const sideSet = new Set(sideMembers);
        const effective = Array.from(votes).filter(uid => sideSet.has(uid));
        votes.clear(); effective.forEach(uid => votes!.add(uid));
        const needed = Math.floor(sideMembers.length / 2) + 1;

        if (effective.length >= needed) advance();
        else io.to(target).emit("passVoteUpdate", { roomId, channelId: arena, side: turn.currentSide, voters: effective, needed });
        return;
      }

      // Not on the current side: only a moderator (owner/admin) may force the turn,
      // to unstick a debate where the side has stalled or emptied out.
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (room && await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false)) { advance(); return; }
      socket.emit("error", { message: spectating ? SPECTATOR_WATCHES : `Only a ${turn.currentSide} participant can vote to pass the turn.` });
    } catch (err) {
      console.error("[passTurn]", err);
    }
  });

  // ── Moderation: appoint / remove moderators (owner or admin only) ────────────
  socket.on("promoteModerator", async ({ roomId, targetUserId }: { roomId: string; targetUserId: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room || room.isDM || isMatchRoomName(roomId) || roomId.startsWith("arena-")) return;   // moderation is for group debate rooms only
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      // Appointing moderators is an owner-level power, deliberately NOT granted to
      // moderators themselves — otherwise a mod could stack the room with allies.
      if (room.creatorId !== socketUser.id && !requestingUser?.isAdmin) {
        socket.emit("error", { message: "Only the room owner can add moderators." });
        return;
      }
      if (targetUserId === room.creatorId) return; // the owner already outranks any moderator
      const target = await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true } });
      if (!target) return;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "RoomModerator" ("id","roomId","userId","createdAt") VALUES (gen_random_uuid()::text,$1,$2,NOW()) ON CONFLICT ("roomId","userId") DO NOTHING`,
        room.id, targetUserId,
      );
      io.to(roomId).emit("moderatorsUpdated", { roomId, moderatorIds: await getRoomModeratorIds(room.id) });
    } catch (err) { console.error("[promoteModerator]", err); }
  });

  socket.on("demoteModerator", async ({ roomId, targetUserId }: { roomId: string; targetUserId: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room || room.isDM || isMatchRoomName(roomId) || roomId.startsWith("arena-")) return;   // moderation is for group debate rooms only
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (room.creatorId !== socketUser.id && !requestingUser?.isAdmin) {
        socket.emit("error", { message: "Only the room owner can remove moderators." });
        return;
      }
      await prisma.$executeRawUnsafe(`DELETE FROM "RoomModerator" WHERE "roomId" = $1 AND "userId" = $2`, room.id, targetUserId);
      io.to(roomId).emit("moderatorsUpdated", { roomId, moderatorIds: await getRoomModeratorIds(room.id) });
    } catch (err) { console.error("[demoteModerator]", err); }
  });

  // ── Moderation: slow mode (per-user post cooldown) ───────────────────────────
  socket.on("setSlowMode", async ({ roomId, seconds }: { roomId: string; seconds: number }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room || room.isDM || isMatchRoomName(roomId) || roomId.startsWith("arena-")) return;   // moderation is for group debate rooms only
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (!(await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false))) {
        socket.emit("error", { message: "Only moderators can set slow mode." });
        return;
      }
      const secs = Math.max(0, Math.min(300, Math.round(Number(seconds) || 0)));
      await prisma.$executeRawUnsafe(`UPDATE "Room" SET "slowModeSeconds" = $1 WHERE "id" = $2`, secs, room.id);
      const cfg = await getRoomModConfig(roomId);
      roomModConfig.set(roomId, { ...cfg, slowModeSeconds: secs });
      io.to(roomId).emit("slowModeUpdated", { roomId, seconds: secs });
    } catch (err) { console.error("[setSlowMode]", err); }
  });

  // ── Moderation: room lock (only moderators may post) ─────────────────────────
  socket.on("setRoomLock", async ({ roomId, locked }: { roomId: string; locked: boolean }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room || room.isDM || isMatchRoomName(roomId) || roomId.startsWith("arena-")) return;   // moderation is for group debate rooms only
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (!(await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false))) {
        socket.emit("error", { message: "Only moderators can lock the room." });
        return;
      }
      const isLocked = !!locked;
      await prisma.$executeRawUnsafe(`UPDATE "Room" SET "isLocked" = $1 WHERE "id" = $2`, isLocked, room.id);
      const cfg = await getRoomModConfig(roomId);
      roomModConfig.set(roomId, { ...cfg, isLocked });
      io.to(roomId).emit("roomLockUpdated", { roomId, locked: isLocked });
    } catch (err) { console.error("[setRoomLock]", err); }
  });

  // ── Moderation: temporary mute / timeout ─────────────────────────────────────
  socket.on("muteUser", async ({ roomId, targetUserId, minutes }: { roomId: string; targetUserId: string; minutes: number }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room || room.isDM || isMatchRoomName(roomId) || roomId.startsWith("arena-")) return;   // moderation is for group debate rooms only
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      const isOwnerAdmin = room.creatorId === socketUser.id || !!requestingUser?.isAdmin;
      if (!isOwnerAdmin && !(await isRoomModerator(socketUser.id, room.id))) {
        socket.emit("error", { message: "Only moderators can mute members." });
        return;
      }
      if (targetUserId === socketUser.id) return;
      // A moderator can't mute the owner or a fellow moderator — only the owner/admin can.
      if (!isOwnerAdmin && (targetUserId === room.creatorId || await isRoomModerator(targetUserId, room.id))) {
        socket.emit("error", { message: "You can't mute another moderator." });
        return;
      }
      // minutes <= 0 → indefinite (expiry stored as 0); otherwise a bounded window (max 7 days).
      const mins = Math.min(60 * 24 * 7, Math.round(Number(minutes) || 0));
      const expiry = mins > 0 ? Date.now() + mins * 60 * 1000 : 0;
      let mm = roomMutes.get(roomId);
      if (!mm) { mm = new Map(); roomMutes.set(roomId, mm); }
      mm.set(targetUserId, expiry);
      io.to(roomId).emit("mutesUpdated", { roomId, mutedUserIds: activeMutedIds(roomId) });
      // Tell the muted user their own expiry (0 = indefinite) so their composer can
      // auto-unlock when it lapses — the room-wide mutesUpdated carries only ids.
      for (const sid of userSockets.get(targetUserId) ?? []) io.to(sid).emit("youMuted", { roomId, until: expiry });
    } catch (err) { console.error("[muteUser]", err); }
  });

  socket.on("unmuteUser", async ({ roomId, targetUserId }: { roomId: string; targetUserId: string }) => {
    try {
      const room = await prisma.room.findUnique({ where: { name: roomId } });
      if (!room || room.isDM || isMatchRoomName(roomId) || roomId.startsWith("arena-")) return;   // moderation is for group debate rooms only
      const requestingUser = await prisma.user.findUnique({ where: { id: socketUser.id } });
      if (!(await canModerateRoom(socketUser.id, room, requestingUser?.isAdmin ?? false))) {
        socket.emit("error", { message: "Only moderators can unmute members." });
        return;
      }
      roomMutes.get(roomId)?.delete(targetUserId);
      io.to(roomId).emit("mutesUpdated", { roomId, mutedUserIds: activeMutedIds(roomId) });
      for (const sid of userSockets.get(targetUserId) ?? []) io.to(sid).emit("youMuted", { roomId, until: null });
    } catch (err) { console.error("[unmuteUser]", err); }
  });
});

app.get("/health", (_req, res) => res.json({ ok: true }));

// Combined lobby fetch — joined rooms + DMs + users in one round trip
app.get("/api/lobby", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const [memberships, dms, users] = await Promise.all([
      prisma.roomMember.findMany({
        where: { userId },
        include: { room: { select: { id: true, name: true, description: true, proposition: true, isPrivate: true, creatorId: true, isDM: true, participant1Id: true, participant2Id: true, _count: { select: { messages: true } } } } },
        orderBy: { joinedAt: "desc" },
      } as any),
      prisma.room.findMany({
        where: { isDM: true, OR: [{ participant1Id: userId }, { participant2Id: userId }] },
        orderBy: { createdAt: "desc" },
        include: { _count: { select: { messages: true } } },
      }),
      prisma.user.findMany({
        where: { id: { not: userId } },
        select: { id: true, username: true, avatarUrl: true },
        orderBy: { username: "asc" },
      }),
    ]);
    // Match rooms — rapid/competitive (`comp-*`, incl. team `comp-t*` and rapid
    // `comp-q*`) and arena bot rooms (`arena-*`) — create a RoomMember per
    // participant, but they are not Common Grounds rooms and must not surface in
    // the lobby's joined-rooms sidebar. Mirror the /api/rooms/browse filter.
    // Nor DMs: they're listed separately (`dms`), but accepting a DM invite
    // makes a membership, so a DM also showed up here under its raw
    // "dm-<id>-<id>" name.
    const rooms = (memberships as any[])
      .map((m: any) => m.room)
      .filter((r: any) => r && !r.isDM && !isMatchRoomName(r.name) && !r.name.startsWith("arena-"));
    res.json({ rooms, dms, users });
  } catch {
    res.status(500).json({ error: "Failed to load lobby" });
  }
});

// Browse all public rooms (for the discover page)
app.get("/api/rooms/browse", async (req, res) => {
  const userId = actorId(req)!;
  try {
    const rooms = await prisma.room.findMany({
      where: {
        isDM: false,
        AND: [
          { NOT: { name: { startsWith: "arena-" } } },
          { NOT: { name: { startsWith: "comp-" } } },
          { NOT: { name: { startsWith: "trn-" } } },
        ],
      },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { _count: { select: { messages: true, members: true } } },
    });
    const [joinedMemberships, fishbowlRows, participantCounts] = await Promise.all([
      userId ? prisma.roomMember.findMany({ where: { userId }, select: { roomId: true } }) : Promise.resolve([]),
      prisma.$queryRawUnsafe<{ id: string; isFishbowl: boolean; fishbowlSeats: number | null }[]>(
        `SELECT "id", "isFishbowl", "fishbowlSeats" FROM "Room" WHERE "isDM" = false`
      ).catch(() => [] as any[]),
      prisma.$queryRawUnsafe<{ roomId: string; count: string }[]>(
        `SELECT "roomId", COUNT(*)::text as count FROM "RoomMember" WHERE "role" = 'PARTICIPANT' GROUP BY "roomId"`
      ).catch(() => [] as any[]),
    ]);
    const joinedIds = new Set(joinedMemberships.map(m => m.roomId));
    const fishbowlMap = new Map((fishbowlRows as any[]).map((f: any) => [f.id, f]));
    const participantMap = new Map((participantCounts as any[]).map((p: any) => [p.roomId, parseInt(p.count)]));
    res.json(rooms.map(({ password: _pw, ...r }) => {
      const fb = fishbowlMap.get(r.id) as any;
      return {
        ...r,
        joined: joinedIds.has(r.id),
        isFishbowl: fb?.isFishbowl ?? false,
        fishbowlSeats: fb?.fishbowlSeats ?? null,
        participantCount: participantMap.get(r.id) ?? 0,
      };
    }));
  } catch {
    res.status(500).json({ error: "Failed to browse rooms" });
  }
});

// POST /api/rooms/:name/join
app.post("/api/rooms/:name/join", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });

    // Check if already a member (don't downgrade an existing participant)
    const existing = await prisma.roomMember.findUnique({
      where: { userId_roomId: { userId, roomId: room.id } },
    });

    // A match's members are its debaters, made when it was paired. Anyone else
    // reaching one — a link, a back button, a URL without ?spectate=1 — used to
    // be made a member here, which counted the round into their stats and let
    // the room treat them as a player. They watch.
    if (!existing && isMatchRoomName(room.name)) {
      return res.json({ ok: true, role: "SPECTATOR" });
    }

    // Membership is access, so this has to gate exactly like the socket's
    // joinRoom does. It used to gate on nothing at all: any signed-in user could
    // POST any room name — DM or private — and be handed a PARTICIPANT row.
    // An existing member passes through, so a user who already cleared the
    // password keeps working when the client backfills their membership.
    if (!existing) {
      if (room.isDM) {
        const mine = room.participant1Id === userId || room.participant2Id === userId;
        if (!mine) return res.status(403).json({ error: "Not your conversation." });
      }
      if (room.isPrivate && room.password && room.creatorId !== userId) {
        const u = await prisma.user.findUnique({ where: { id: userId }, select: { isAdmin: true } });
        if (!u?.isAdmin) {
          const password = typeof req.body?.password === "string" ? req.body.password : "";
          if (!password) return res.status(401).json({ error: "Password required.", code: "password_required" });
          if (pwBlocked(userId, room.name)) {
            return res.status(429).json({ error: "Too many attempts. Wait a minute and try again." });
          }
          const valid = await bcrypt.compare(password, room.password);
          if (!valid) { pwRecordFail(userId, room.name); return res.status(403).json({ error: "Incorrect password." }); }
          pwClear(userId, room.name);
        }
      }
    }

    let role = "PARTICIPANT";
    if (!existing) {
      // Seat and member limit both decided under the room's lock, with the
      // role set in the insert itself (see admitToRoom).
      const admitted = await admitToRoom(userId, room as any);
      if (!admitted) return res.status(409).json({ error: ROOM_FULL, code: "room_full" });
      role = admitted;
    } else {
      role = (existing as any).role ?? "PARTICIPANT";
    }

    res.json({ ok: true, role });
  } catch {
    res.status(500).json({ error: "Failed to join room" });
  }
});

// POST /api/rooms/:name/leave
app.post("/api/rooms/:name/leave", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    await prisma.roomMember.deleteMany({ where: { userId, roomId: room.id } });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to leave room" });
  }
});

app.get("/api/rooms", async (_req, res) => {
  const rooms = await prisma.room.findMany({
    // Group rooms. Match and bot rooms have their own surfaces, and listing
    // them here handed out every round under its raw id.
    where: { isDM: false, NOT: [{ name: { startsWith: "comp-" } }, { name: { startsWith: "trn-" } }, { name: { startsWith: "arena-" } }] },
    orderBy: { createdAt: "desc" },
    take: 50,
    include: { _count: { select: { messages: true } } },
  });
  res.json(rooms.map(({ password: _pw, ...r }) => r));
});

// Lazy-load full image data for a specific message (history sends stubs)
app.get("/api/messages/:id/image", heavyReadLimiter, async (req, res) => {
  try {
    const msg = await prisma.message.findUnique({ where: { id: req.params.id as string } });
    if (!msg || !msg.content.startsWith('{"type":"image"')) return res.status(404).json({ error: "Not found" });
    // An image from a DM or private room is that room's content — a message id
    // (they appear in claims and tapes) was enough to fetch it.
    if (!(await restMayReadRoomById(actorId(req), msg.roomId))) return res.status(404).json({ error: "Not found" });
    if (await isMessageDeleted(msg.id)) return res.status(404).json({ error: "Not found" });
    const parsed = JSON.parse(msg.content);
    res.json({ src: parsed.src, filename: parsed.filename });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/arena-score — live proposition score (0 = bot winning, 100 = human winning, 50 = even)
app.post("/api/arena-score", async (req, res) => {
  try {
    const { roomName } = req.body as { roomName: string };
    if (!roomName) return res.status(400).json({ error: "roomName required" });
    const roomRows = await prisma.$queryRawUnsafe<{ id: string; botId: string | null }[]>(
      `SELECT id, "botId" FROM "Room" WHERE name = $1 LIMIT 1`, roomName,
    );
    if (!roomRows.length) return res.json({ score: 50 });
    const { id: roomDbId, botId } = roomRows[0];
    if (!botId) return res.json({ score: 50 });
    const score = await scoreMatch(roomDbId, botId, prisma);
    res.json({ score });
  } catch (e) {
    console.error("[arena-score]", e);
    res.json({ score: 50 });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Proposition bar — the live persuasion score on competitive matches
//
// Each side's credibility-weighted claim points (SUPPORTED*2 - REFUTED*3, min 1
// base per debater) give a raw share, sharpened toward the extremes. Starts
// 50/50, recomputed on each full exchange (both sides post since the last
// update), frozen between. This bar is also the win condition for competitive
// proposition matches: the room triggers the judge when it crosses the
// threshold, so what spectators see is exactly what ends the match.
// ═══════════════════════════════════════════════════════════════════════════
const BAR_SHARPEN = 2.5;               // >1 pushes the bar toward the extremes
const TIE_EPSILON = 0.02;              // |priceA-0.5| below this at close => draw
const PRICE_MIN = 0.02, PRICE_MAX = 0.98;
// A per-side neutral prior, ~one average claim's worth of score. It keeps the
// bar centred before anyone has a scored claim and stops a single early verdict
// from slamming it to an extreme; real claim scores swamp it as the debate builds.
const PROP_PRIOR = 50;
// Rapid's is heavier. At 50, one strong opening message (~93) put the bar at 93%
// before the other side had said a word — because the prior is added to each
// side's AVERAGE, which doesn't grow, it's no match for a single high score once
// sharpened. 150 reads that opening at 77%. The cost is a flatter bar all round:
// a round needs about an 8-point gap in average quality to clear the ±2% void
// band, up from 4.5. Rapid only, deliberately: Battle Grounds "win at X%"
// matches cross a threshold on this same bar, and at 150 even a 90-vs-50 rout
// reads 61% — anything set to win at 65% or more would become unwinnable.
const RAPID_PROP_PRIOR = 150;

// roomName -> which sides have spoken since the last bar update
const exchangeTracker = new Map<string, { a: boolean; b: boolean }>();

// What a competitive room is about and who is in it. Read off matchConfig, a
// raw column the Prisma model doesn't know — hence the query rather than a
// select. Null for rooms that aren't matches.
interface MatchContext { topic: string | null; isRapid: boolean; participants: string[] }
async function matchContext(roomId: string): Promise<MatchContext | null> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ matchConfig: string | null }[]>(
      `SELECT "matchConfig" FROM "Room" WHERE id = $1`, roomId,
    );
    const raw = rows[0]?.matchConfig;
    if (!raw) return null;
    const cfg = JSON.parse(raw);
    const participants: string[] = cfg.isTeam
      ? [...(cfg.teamA ?? []), ...(cfg.teamB ?? [])]
      : [cfg.challengerId, cfg.challengedId].filter((x: unknown): x is string => typeof x === "string");
    return { topic: typeof cfg.topic === "string" ? cfg.topic : null, isRapid: cfg.isRapid === true, participants };
  } catch {
    return null;
  }
}

// A stored win condition, reduced to the fields a win condition has.
//
// It's spread LAST into a match's matchConfig, after the participants, topic
// and mode flags — and it was stored straight from the request body. So a
// challenger could post `{type:"exchanges", limit:10, challengedId:<self>}` (or
// `teamB: []`) and the room's participant list no longer had the real opponent
// in it: they were refused at "Only the debaters can speak" while the poster
// argued unopposed and won the rating. Same for topic, isRapid, tournamentId.
// Read through this at every spread, so rows already stored are defused too.
function parseWinCondition(raw: string | null | undefined): { type: string; limit?: number; minutes?: number; threshold?: number } {
  let wc: any = null;
  try { wc = JSON.parse(raw ?? ""); } catch { /* fall through to default */ }
  const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : undefined);
  if (wc?.type === "time") return { type: "time", minutes: num(wc.minutes, 1, 120) ?? 10 };
  if (wc?.type === "proposition") return { type: "proposition", threshold: num(wc.threshold, 50, 95) ?? 75 };
  return { type: "exchanges", limit: num(wc?.limit, 1, 100) ?? 10 };
}

// The three human messages before `before` in the same thread — what the
// claim evaluator needs to tell a rebuttal from a standalone assertion.
async function priorContext(roomId: string, channelId: string | null, before: Date): Promise<string> {
  const prior = await prisma.message.findMany({
    where: { roomId, channelId, senderType: SenderType.HUMAN, createdAt: { lt: before } },
    orderBy: { createdAt: "desc" },
    take: 3,
    include: { user: { select: { username: true } } },
  });
  return prior.reverse().map((m) => `${m.user?.username ?? "User"}: ${m.content.slice(0, 300)}`).join("\n");
}

function sharpenProb(p: number): number {
  const g = BAR_SHARPEN;
  const a = Math.pow(p, g), b = Math.pow(1 - p, g);
  const v = a + b > 0 ? a / (a + b) : 0.5;
  return Math.min(PRICE_MAX, Math.max(PRICE_MIN, v));
}

async function createProposition(opts: { roomName: string; matchType: "1v1" | "team"; sideA: string[]; sideB: string[]; labelA: string; labelB: string }): Promise<void> {
  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "MatchProposition" ("id","roomName","matchType","sideA","sideB","labelA","labelB","priceA","status")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,0.5,'open')
       ON CONFLICT ("roomName") DO NOTHING`,
      opts.roomName, opts.matchType, JSON.stringify(opts.sideA), JSON.stringify(opts.sideB), opts.labelA, opts.labelB,
    );
  } catch (e) { console.error("[createProposition]", e); }
}

// Recompute the sharpened proposition-bar probability from room-scoped claims.
//
// `record: false` refreshes the live bar without appending a trajectory point or
// advancing the exchange counter. Rapid refreshes on every verdict so the bar
// moves when an argument lands — the exchange-gated recompute alone always ran
// while the second message's claim was still PENDING, so the bar lagged a whole
// exchange behind what had been said. The Tape is labelled by exchange, though,
// so only the exchange-boundary recompute writes a point.
async function recomputePropositionBar(roomName: string, { record = true }: { record?: boolean } = {}): Promise<void> {
  try {
    const mRows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "MatchProposition" WHERE "roomName"=$1 AND status='open' LIMIT 1`, roomName);
    if (!mRows.length) return;
    const prop = mRows[0];
    const sideA: string[] = JSON.parse(prop.sideA), sideB: string[] = JSON.parse(prop.sideB);
    const roomRow = await prisma.room.findUnique({ where: { name: roomName }, select: { id: true } });
    if (!roomRow) return;
    // Each staked claim is scored 0–100 by the evaluator, blending the verdict
    // (SUPPORTED > CONTESTED > REFUTED) with relevance, evidence, logic and impact.
    // The bar is side A's share of that quality-weighted total. Scoring on claim
    // QUALITY — not just the comparatively rare SUPPORTED/REFUTED verdict — means
    // an all-CONTESTED opinion debate (the norm) still separates the two debaters
    // instead of pinning the bar at 0.5, which used to void almost every round.
    const scoreRows = await prisma.$queryRawUnsafe<{ claimantId: string; total: number }[]>(
      // AVERAGE, not sum. Summing made the bar a volume meter: splitting one good
      // argument across four messages minted four claims and beat one strong one,
      // so the winning strategy was to talk more rather than argue better — in a
      // product whose entire premise is argument quality. Averaging also matches
      // what the Arena judge already uses, which is what lets the bar and the
      // verdict finally be computed from the same number.
      `SELECT "claimantId", COALESCE(AVG(score), 0)::float AS total FROM "Claim"
       WHERE "roomId"=$1 AND status IN ('SUPPORTED','CONTESTED','REFUTED') GROUP BY "claimantId"`, roomRow.id,
    );
    const scoreOf: Record<string, number> = {};
    for (const r of scoreRows) scoreOf[r.claimantId] = Number(r.total);
    // Read from the match row, not the room name: Battle Grounds names are
    // comp-<last 6 of the challenge id>-…, which can start with "q" too.
    const rapidRows = await prisma.$queryRawUnsafe<{ isRapid: boolean | null }[]>(
      `SELECT "isRapid" FROM "CompetitiveMatch" WHERE "roomName"=$1 LIMIT 1`, roomName,
    );
    const prior = rapidRows[0]?.isRapid ? RAPID_PROP_PRIOR : PROP_PRIOR;
    const strength = (ids: string[]) => prior + ids.reduce((t, id) => t + (scoreOf[id] ?? 0), 0);
    const pa = strength(sideA), pb = strength(sideB);
    const raw = pa / (pa + pb);   // both sides carry the prior, so this is always defined
    const priceA = sharpenProb(raw);
    if (!record) {
      await prisma.$executeRawUnsafe(`UPDATE "MatchProposition" SET "priceA"=$1 WHERE "roomName"=$2`, priceA, roomName);
      io.to(roomName).emit("propositionUpdate", { roomName, priceA, priceB: 1 - priceA });
      return;
    }
    await prisma.$executeRawUnsafe(`UPDATE "MatchProposition" SET "priceA"=$1, "lastExchange"="lastExchange"+1 WHERE "roomName"=$2`, priceA, roomName);

    // Keep the TRAJECTORY, not just the latest value. The UPDATE above overwrites
    // priceA in place, so the shape of the match — the single most watchable and
    // most teachable thing this format produces — was being destroyed on every
    // exchange. One append per exchange makes a finished match reviewable instead
    // of a dead transcript. Best-effort: losing a tick must never cost a live match.
    prisma.$executeRawUnsafe(
      `INSERT INTO "MatchPropositionPoint" ("roomName","exchange","priceA")
       VALUES ($1, (SELECT "lastExchange" FROM "MatchProposition" WHERE "roomName"=$1), $2)`,
      roomName, priceA,
    ).catch(() => { /* trajectory is a nice-to-have; the match is not */ });

    io.to(roomName).emit("propositionUpdate", { roomName, priceA, priceB: 1 - priceA });
  } catch (e) { console.error("[recomputePropositionBar]", e); }
}

// Called on every human message in a comp- room; recomputes the bar once both
// sides have spoken since the last update (a "full exchange").
async function trackExchangeMessage(roomName: string, senderId: string): Promise<void> {
  try {
    const mRows = await prisma.$queryRawUnsafe<any[]>(`SELECT "sideA","sideB" FROM "MatchProposition" WHERE "roomName"=$1 AND status='open' LIMIT 1`, roomName);
    if (!mRows.length) return;
    const sideA: string[] = JSON.parse(mRows[0].sideA), sideB: string[] = JSON.parse(mRows[0].sideB);
    const side = sideA.includes(senderId) ? "a" : sideB.includes(senderId) ? "b" : null;
    if (!side) return;
    const t = exchangeTracker.get(roomName) ?? { a: false, b: false };
    t[side] = true;
    if (t.a && t.b) {
      exchangeTracker.set(roomName, { a: false, b: false });
      await recomputePropositionBar(roomName);
    } else {
      exchangeTracker.set(roomName, t);
    }
  } catch (e) { console.error("[trackExchangeMessage]", e); }
}

// Freeze the bar at its final value when the match ends.
async function settleProposition(roomName: string): Promise<void> {
  try {
    await recomputePropositionBar(roomName);                 // capture the final bar
    const mRows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "MatchProposition" WHERE "roomName"=$1 AND status='open' LIMIT 1`, roomName);
    if (!mRows.length) return;
    const prop = mRows[0];
    const priceA: number = prop.priceA;
    const tie = Math.abs(priceA - 0.5) < TIE_EPSILON;
    const winSide: "A" | "B" | null = tie ? null : (priceA > 0.5 ? "A" : "B");
    await prisma.$executeRawUnsafe(`UPDATE "MatchProposition" SET status='settled', "winningSide"=$1, "priceA"=$2, "settledAt"=NOW() WHERE id=$3`, winSide, priceA, prop.id);
    exchangeTracker.delete(roomName);
    rapidMoveOnVotes.delete(roomName);
    io.to(roomName).emit("propositionSettled", { roomName, winningSide: winSide, priceA });
  } catch (e) { console.error("[settleProposition]", e); }
}

interface PropositionStat { priceA: number; labelA: string; labelB: string; status: string }

// Fetch the proposition bar for a set of rooms in a single query.
async function propositionStats(roomNames: string[]): Promise<Map<string, PropositionStat>> {
  const out = new Map<string, PropositionStat>();
  if (!roomNames.length) return out;
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT "roomName", "priceA", "labelA", "labelB", status FROM "MatchProposition"
       WHERE "roomName" = ANY($1::text[])`,
      roomNames,
    );
    for (const r of rows) {
      out.set(r.roomName, { priceA: Number(r.priceA), labelA: r.labelA, labelB: r.labelB, status: r.status });
    }
  } catch (e) { console.error("[propositionStats]", e); }
  return out;
}

// ── Proposition endpoint ──────────────────────────────────────────────────────
app.get("/api/proposition/:roomName", async (req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "MatchProposition" WHERE "roomName"=$1 LIMIT 1`, req.params.roomName);
    if (!rows.length) return res.json({ proposition: null });
    const m = rows[0];
    let topic = "";
    try {
      const r = await prisma.$queryRawUnsafe<{ matchConfig: string | null }[]>(`SELECT "matchConfig" FROM "Room" WHERE name=$1`, m.roomName);
      topic = (r[0]?.matchConfig ? JSON.parse(r[0].matchConfig).topic : "") ?? "";
    } catch { /* no topic */ }
    res.json({ proposition: { roomName: m.roomName, matchType: m.matchType, labelA: m.labelA, labelB: m.labelB, priceA: m.priceA, priceB: 1 - m.priceA, status: m.status, winningSide: m.winningSide, topic } });
  } catch (e) { console.error("[proposition get]", e); res.status(500).json({ error: "Server error" }); }
});

// ── ELO ─────────────────────────────────────────────────────────────────────
function calcElo(ratingA: number, ratingB: number, aWon: boolean, K = 32): { newA: number; newB: number } {
  const expected = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
  const score = aWon ? 1 : 0;
  return {
    newA: Math.round(ratingA + K * (score - expected)),
    newB: Math.round(ratingB + K * ((1 - score) - (1 - expected))),
  };
}

// Recompute and persist a user's per-category rubric averages from their claims.
// Fire-and-forget after each claim evaluation; feeds the profile + medals.
async function updateUserClaimStats(userId: string): Promise<void> {
  try {
    await prisma.$executeRawUnsafe(
      `UPDATE "User" u SET
         "avgClaimScore" = COALESCE(a.avg_score, 0),
         "avgAccuracy"   = COALESCE(a.avg_accuracy, 0),
         "avgRelevance"  = COALESCE(a.avg_relevance, 0),
         "avgEvidence"   = COALESCE(a.avg_evidence, 0),
         "avgLogic"      = COALESCE(a.avg_logic, 0),
         "avgImpact"     = COALESCE(a.avg_impact, 0),
         "claimsRated"   = COALESCE(a.n, 0)
       FROM (
         SELECT
           AVG("score")                                                                     AS avg_score,
           AVG(CASE status WHEN 'SUPPORTED' THEN 10 WHEN 'CONTESTED' THEN 5 ELSE 0 END)     AS avg_accuracy,
           AVG("relevance" * 10)                                                            AS avg_relevance,
           AVG("evidence")                                                                  AS avg_evidence,
           AVG("logic")                                                                     AS avg_logic,
           AVG("impact")                                                                    AS avg_impact,
           COUNT(*)                                                                         AS n
         FROM "Claim"
         WHERE "claimantId" = $1 AND status != 'PENDING' AND "score" IS NOT NULL
       ) a
       WHERE u.id = $1`,
      userId,
    );
  } catch (e) {
    console.error("[updateUserClaimStats]", e);
  }
}

// Bump a user's daily activity streak. Called on message send (fire-and-forget).
// Same day → no change; consecutive day → +1; gap → reset to 1. Tracks longest.
async function bumpDailyStreak(userId: string): Promise<void> {
  try {
    await prisma.$executeRawUnsafe(
      `UPDATE "User" u SET
         "dailyStreak"   = ns.new_streak,
         "longestStreak" = GREATEST(u."longestStreak", ns.new_streak),
         "lastActiveDay" = CURRENT_DATE
       FROM (
         SELECT CASE
           WHEN "lastActiveDay" = CURRENT_DATE - 1 THEN "dailyStreak" + 1
           WHEN "lastActiveDay" = CURRENT_DATE      THEN "dailyStreak"
           ELSE 1
         END AS new_streak
         FROM "User" WHERE id = $1
       ) ns
       WHERE u.id = $1 AND (u."lastActiveDay" IS DISTINCT FROM CURRENT_DATE)`,
      userId,
    );
  } catch (e) {
    console.error("[bumpDailyStreak]", e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Battle Grounds — ranked human-vs-human debate
//
// Entry gate: ranked competition is not the first thing a new account should do.
// You prove yourself in Training Grounds first — earn a Grounds Score (>= 3
// verified claims) AND win at least one RANKED Training Grounds match. Ranked
// arena wins are anti-farm gated (curated, two-sided propositions only), so this
// half can't be faked. Both halves are required — a combination gate.
//
// Provisional rating: a competitor's first few ranked matches move their ELO with
// a larger K so they converge toward their true rating fast, and are flagged
// provisional so the ladder reads honestly. Rapid Fire uses a separate ladder and
// is exempt from all of this.
// ═══════════════════════════════════════════════════════════════════════════
const BG_RATED_NEED = 3;               // verified claims for a Grounds Score
const BG_ARENA_WINS_NEED = 1;          // ranked Training Grounds wins
const BG_MAX_OPEN_CHALLENGES = 3;      // open 1v1 challenges a user may hold
const BG_CHALLENGE_TTL_HOURS = 24;     // an open challenge goes stale after this
const BG_PROVISIONAL_MATCHES = 5;      // ranked matches to graduate from provisional
const BG_K_PROVISIONAL = 48;           // faster ELO convergence while provisional
const BG_K_STABLE = 32;

interface BattleEligibility {
  eligible: boolean;
  claimsRated: number; ratedNeed: number;
  arenaWins: number; arenaNeed: number;
  battleMatches: number; provisional: boolean;
}

// Count a user's completed RANKED (non-rapid) competitive matches — the signal
// for both provisional status and the "matches played" a card can show.
async function battleMatchesPlayed(userId: string): Promise<number> {
  try {
    const r = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*) AS n FROM "CompetitiveMatch"
       WHERE status = 'complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL
         AND ("challengerId" = $1 OR "challengedId" = $1)`,
      userId,
    );
    return Number(r[0]?.n ?? 0);
  } catch { return 0; }
}

async function battleEligibility(userId: string): Promise<BattleEligibility> {
  let claimsRated = 0, arenaWins = 0;
  try {
    const u = await prisma.$queryRawUnsafe<{ claimsRated: number | null }[]>(
      `SELECT "claimsRated" FROM "User" WHERE id = $1`, userId,
    );
    claimsRated = Number(u[0]?.claimsRated ?? 0);
  } catch { /* column may be absent */ }
  try {
    const a = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*) AS n FROM "ArenaMatch" WHERE "userId" = $1 AND winner = 'human' AND ranked = true`,
      userId,
    );
    arenaWins = Number(a[0]?.n ?? 0);
  } catch { /* table/column may be absent */ }
  const battleMatches = await battleMatchesPlayed(userId);
  const eligible = claimsRated >= BG_RATED_NEED && arenaWins >= BG_ARENA_WINS_NEED;
  return {
    eligible,
    claimsRated, ratedNeed: BG_RATED_NEED,
    arenaWins, arenaNeed: BG_ARENA_WINS_NEED,
    battleMatches, provisional: battleMatches < BG_PROVISIONAL_MATCHES,
  };
}

// GET /api/battle/eligibility — can the caller enter Battle Grounds yet, and are
// they still provisionally rated?
app.get("/api/battle/eligibility", async (req, res) => {
  try {
    const userId = actorId(req)!;
    if (!userId) return res.status(401).json({ error: "Authentication required" });
    res.json(await battleEligibility(userId));
  } catch (e) {
    console.error("[battle eligibility]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/battle/me — your standing on the Battle Grounds ladder, and nothing
// else. Mirrors /api/rapid/me: the header on /compete used to fetch the whole
// profile payload (credibility, medals, a dozen counts) to read one rating, and
// could only work out your rank if you happened to be in the top 25.
app.get("/api/battle/me", async (req, res) => {
  const uid = actorId(req);
  if (!uid) return res.status(401).json({ error: "Sign in required" });
  try {
    const [eloRows, recordRows, rankRows] = await Promise.all([
      prisma.$queryRawUnsafe<any[]>(`SELECT elo::int AS elo FROM "User" WHERE id = $1`, uid),
      prisma.$queryRawUnsafe<any[]>(
        `SELECT COUNT(*) FILTER (WHERE "winnerId" = $1)::int AS wins,
                COUNT(*) FILTER (WHERE "winnerId" IS NOT NULL AND "winnerId" <> $1)::int AS losses,
                COUNT(*) FILTER (WHERE "winnerId" IS NULL)::int AS draws
         FROM "CompetitiveMatch"
         WHERE status = 'complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL
           AND ("challengerId" = $1 OR "challengedId" = $1)`, uid),
      // Same cohort as GET /api/leaderboard and the profile's competitiveRank.
      prisma.$queryRawUnsafe<any[]>(
        `WITH cohort AS (
           SELECT u.id, u.elo FROM "User" u
           WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND (u.elo <> 1200
              OR EXISTS (SELECT 1 FROM "CompetitiveMatch" cm
                          WHERE cm.status = 'complete' AND (cm."isRapid" IS NOT TRUE) AND cm."tournamentId" IS NULL AND cm."winnerId" = u.id))
         ),
         r AS (SELECT id, RANK() OVER (ORDER BY elo DESC) AS rank, COUNT(*) OVER () AS total FROM cohort)
         SELECT rank::int AS rank, total::int AS total FROM r WHERE id = $1`, uid),
    ]);
    const played = await battleMatchesPlayed(uid);
    res.json({
      elo: Number(eloRows[0]?.elo ?? 1200),
      wins: Number(recordRows[0]?.wins ?? 0),
      losses: Number(recordRows[0]?.losses ?? 0),
      draws: Number(recordRows[0]?.draws ?? 0),
      battleMatches: played,
      provisional: played < BG_PROVISIONAL_MATCHES,
      provisionalAfter: BG_PROVISIONAL_MATCHES,
      // null until you're in the cohort — unranked is not the same as last.
      rank: rankRows[0]?.rank != null ? Number(rankRows[0].rank) : null,
      total: rankRows[0]?.total != null ? Number(rankRows[0].total) : null,
    });
  } catch (e) { console.error("[GET /api/battle/me]", e); res.status(500).json({ error: "Server error" }); }
});

// GET /api/challenges — list open challenges (optionally excluding the requesting user's own)
app.get("/api/challenges", async (req, res) => {
  try {
    const excludeUserId = actorId(req);
    const rows = excludeUserId
      ? await prisma.$queryRawUnsafe<any[]>(
          `SELECT c.*, u.username, u.elo,
             (SELECT COUNT(*)::int FROM "CompetitiveMatch" cm
                WHERE cm.status='complete' AND (cm."isRapid" IS NOT TRUE) AND cm."tournamentId" IS NULL
                  AND (cm."challengerId" = u.id OR cm."challengedId" = u.id)) AS "battleMatches"
           FROM "Challenge" c
           JOIN "User" u ON c."userId" = u.id
           WHERE c.status = 'open' AND c."userId" != $1
             AND c."createdAt" > NOW() - INTERVAL '${BG_CHALLENGE_TTL_HOURS} hours'
             AND NOT EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = c.id)
           ORDER BY c."createdAt" DESC LIMIT 50`,
          excludeUserId,
        )
      : await prisma.$queryRawUnsafe<any[]>(
          `SELECT c.*, u.username, u.elo,
             (SELECT COUNT(*)::int FROM "CompetitiveMatch" cm
                WHERE cm.status='complete' AND (cm."isRapid" IS NOT TRUE) AND cm."tournamentId" IS NULL
                  AND (cm."challengerId" = u.id OR cm."challengedId" = u.id)) AS "battleMatches"
           FROM "Challenge" c
           JOIN "User" u ON c."userId" = u.id
           WHERE c.status = 'open'
             AND c."createdAt" > NOW() - INTERVAL '${BG_CHALLENGE_TTL_HOURS} hours'
             AND NOT EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = c.id)
           ORDER BY c."createdAt" DESC LIMIT 50`,
        );
    res.json(rows);
  } catch (e) {
    console.error("[challenges GET]", e);
    res.status(500).json({ error: "Failed to fetch challenges" });
  }
});

// GET /api/challenges/mine — challenges posted by a specific user
app.get("/api/challenges/mine", async (req, res) => {
  try {
    const userId = actorId(req)!;
    if (!userId) return res.status(400).json({ error: "userId required" });
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT c.*, u.username, u.elo FROM "Challenge" c
       JOIN "User" u ON c."userId" = u.id
       WHERE c."userId" = $1
         AND NOT EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = c.id)
       ORDER BY c."createdAt" DESC LIMIT 50`,
      userId,
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Failed to fetch your challenges" });
  }
});

// POST /api/challenges — post a new challenge
app.post("/api/challenges", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { claim, stance, winCondition, propositionId } = req.body as {
      claim?: string; stance: "affirmative" | "negative"; winCondition: object; propositionId?: string;
    };
    if (!userId || !stance || !winCondition) {
      return res.status(400).json({ error: "stance and winCondition required" });
    }

    // A curated pick is resolved SERVER-SIDE from the id. The client sends the id,
    // never the text — otherwise "curated" would just be a label anyone could put
    // on arbitrary text, and the provenance column would lie.
    let finalClaim = (claim ?? "").trim();
    let curatedId: string | null = null;
    if (typeof propositionId === "string" && propositionId) {
      const p = await prisma.$queryRawUnsafe<{ id: string; text: string }[]>(
        `SELECT id, text FROM "Proposition" WHERE id = $1 AND status = 'live' LIMIT 1`, propositionId);
      if (!p[0]) return res.status(400).json({ error: "That claim is no longer available. Pick another." });
      finalClaim = p[0].text;
      curatedId = p[0].id;
    }
    if (!finalClaim) return res.status(400).json({ error: "Pick a claim or write your own." });
    if (finalClaim.length > 300) return res.status(400).json({ error: "That claim is too long — keep it under 300 characters." });
    const elig = await battleEligibility(userId);
    if (!elig.eligible) {
      return res.status(403).json({ error: "Finish your Battle Grounds entry requirements first.", reason: "locked", eligibility: elig });
    }
    // Anti-spam: cap the open 1v1 challenges a user may hold at once. Stale ones
    // past the TTL don't count — the board already hides them.
    const openRows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*) AS n FROM "Challenge" c
       WHERE c."userId" = $1 AND c.status = 'open'
         AND c."createdAt" > NOW() - INTERVAL '${BG_CHALLENGE_TTL_HOURS} hours'
         AND NOT EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = c.id)`,
      userId,
    );
    if (Number(openRows[0]?.n ?? 0) >= BG_MAX_OPEN_CHALLENGES) {
      return res.status(409).json({ error: `You already have ${BG_MAX_OPEN_CHALLENGES} open challenges. Withdraw one or wait for one to be accepted.` });
    }
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO "Challenge" ("id","userId","claim","stance","winCondition","propositionId")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5) RETURNING "id"`,
      userId, finalClaim, stance, JSON.stringify(winCondition), curatedId,
    );

    // A user-written claim becomes a candidate for the curated set: the same
    // draft queue the AI generator feeds, reviewed at /admin. This is how the
    // standard set grows out of what people actually want to argue, instead of
    // only what an admin thought of. Best-effort and de-duplicated by the table's
    // UNIQUE(text) — a collision means the claim already exists, which is fine.
    if (!curatedId) {
      prisma.$executeRawUnsafe(
        `INSERT INTO "Proposition" ("text","categoryId","status","source")
         VALUES ($1,'society','draft','user') ON CONFLICT ("text") DO NOTHING`, finalClaim,
      ).catch(() => { /* never block posting a challenge on the suggestion */ });
    }

    res.json({ id: rows[0].id, curated: !!curatedId });
  } catch (e) {
    console.error("[challenges POST]", e);
    res.status(500).json({ error: "Failed to post challenge" });
  }
});

// DELETE /api/challenges/:id — cancel a challenge (poster only)
app.delete("/api/challenges/:id", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { id } = req.params;
    await prisma.$executeRawUnsafe(
      `UPDATE "Challenge" SET status = 'cancelled' WHERE id = $1 AND "userId" = $2 AND status = 'open'`,
      id, userId,
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to cancel challenge" });
  }
});

// POST /api/challenges/:id/accept — accept a challenge, create competitive room
app.post("/api/challenges/:id/accept", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { id: challengeId } = req.params;
    if (!userId) return res.status(400).json({ error: "userId required" });

    const elig = await battleEligibility(userId);
    if (!elig.eligible) {
      return res.status(403).json({ error: "Finish your Battle Grounds entry requirements first.", reason: "locked", eligibility: elig });
    }

    // Fetch challenge
    // A 1v1 challenge: no team roster, and still on the board. A team challenge
    // accepted here became a 1v1 match between two team captains, its roster
    // stranded; and an expired one, hidden from the board, could still be
    // taken by id.
    const challenges = await prisma.$queryRawUnsafe<any[]>(
      `SELECT c.*, u.username AS "challengerUsername", u.elo AS "challengerElo"
       FROM "Challenge" c JOIN "User" u ON c."userId" = u.id
       WHERE c.id = $1 AND c.status = 'open'
         AND c."createdAt" > NOW() - INTERVAL '${BG_CHALLENGE_TTL_HOURS} hours'
         AND NOT EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = c.id)`,
      challengeId,
    );
    if (challenges.length === 0) return res.status(404).json({ error: "Challenge not found or already taken" });
    const challenge = challenges[0];
    if (challenge.userId === userId) return res.status(400).json({ error: "Cannot accept your own challenge" });

    // Fetch acceptor ELO
    const acceptorRows = await prisma.$queryRawUnsafe<{ elo: number }[]>(
      `SELECT elo FROM "User" WHERE id = $1`, userId,
    );
    const challengedElo = acceptorRows[0]?.elo ?? 1200;

    // Mark challenge matched — conditionally, and only once. The status was
    // read above and then overwritten unconditionally, so two people accepting
    // together both got through: two rooms and two matches for one challenge.
    // The same 1v1 test inside the claim itself, so the row taken is the row
    // that was checked.
    const took = await prisma.$executeRawUnsafe(
      `UPDATE "Challenge" SET status = 'matched' WHERE id = $1 AND status = 'open'
         AND NOT EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = $1)`, challengeId,
    );
    if (took !== 1) return res.status(409).json({ error: "Challenge not found or already taken" });

    // What the match is ABOUT, carried onto the match itself.
    //
    // A curated challenge already knows its proposition, but none of that reached
    // the match: matchConfig didn't carry the id and the CompetitiveMatch insert
    // omitted both columns even though they exist and Rapid populates them. So the
    // flagship mode forgot its own subject the moment a challenge was accepted —
    // which is why the post-match "did that move you?" can't fire here, why domain
    // reputation is impossible, and why Pro analytics buckets every ranked 1v1 as
    // uncategorised. Snapshot rather than join: a retired or reworded proposition
    // must not silently rewrite the history of a match already played.
    let categoryId: string | null = null;
    if (challenge.propositionId) {
      const pr = await prisma.$queryRawUnsafe<{ categoryId: string }[]>(
        `SELECT "categoryId" FROM "Proposition" WHERE id = $1 LIMIT 1`, challenge.propositionId,
      ).catch(() => [] as any[]);
      categoryId = pr[0]?.categoryId ?? null;
    }

    // Create competitive room
    const shortId = Date.now().toString(36).slice(-5);
    const roomName = `comp-${challengeId.slice(-6)}-${shortId}`;
    const wc = parseWinCondition(challenge.winCondition);
    const matchConfig = JSON.stringify({
      isCompetitive: true,
      challengeId,
      challengerId: challenge.userId,
      challengedId: userId,
      challengerStance: challenge.stance,
      challengedStance: challenge.stance === "affirmative" ? "negative" : "affirmative",
      topic: challenge.claim,
      propositionId: challenge.propositionId ?? null,
      categoryId,
      ...wc,
    });

    const room = await prisma.room.create({ data: { name: roomName, isPrivate: false, creatorId: challenge.userId } } as any);
    await prisma.$executeRawUnsafe(
      `UPDATE "Room" SET "matchConfig" = $1 WHERE "id" = $2`, matchConfig, room.id,
    );
    await prisma.roomMember.createMany({
      data: [{ userId: challenge.userId, roomId: room.id }, { userId, roomId: room.id }],
    } as any);

    // Create CompetitiveMatch record
    await prisma.$executeRawUnsafe(
      `INSERT INTO "CompetitiveMatch"
         ("id","challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName","challengerEloBefore","challengedEloBefore","propositionId","categoryId")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      challengeId, challenge.userId, userId,
      challenge.stance, challenge.stance === "affirmative" ? "negative" : "affirmative",
      roomName, challenge.challengerElo ?? 1200, challengedElo,
      challenge.propositionId ?? null, categoryId,
    );

    // Open the proposition bar for this match
    try {
      const names = await prisma.$queryRawUnsafe<{ id: string; username: string }[]>(`SELECT id, username FROM "User" WHERE id = ANY($1::text[])`, [challenge.userId, userId]);
      const nm = (id: string) => names.find((n) => n.id === id)?.username ?? "Debater";
      await createProposition({ roomName, matchType: "1v1", sideA: [challenge.userId], sideB: [userId], labelA: nm(challenge.userId), labelB: nm(userId) });
    } catch (e) { console.error("[proposition 1v1]", e); }

    // Notify the challenge poster via socket
    const posterSockets = userSockets.get(challenge.userId);
    if (posterSockets) {
      const acceptorUser = await prisma.user.findUnique({ where: { id: userId }, select: { username: true } });
      for (const sid of posterSockets) {
        io.to(sid).emit("challengeAccepted", { roomName, challengeId, acceptedBy: acceptorUser?.username ?? "Someone" });
      }
    }

    res.json({ roomName });
  } catch (e) {
    console.error("[challenges accept]", e);
    res.status(500).json({ error: "Failed to accept challenge" });
  }
});

// POST /api/competitive/complete — AI judge + ELO update (idempotent)
// Judge a competitive match, settle ELO, and broadcast the result. Idempotent —
// both clients race to call this, and a Rapid Fire forfeit calls it server-side,
// so the second caller gets the stored result rather than a second judgement.
// Returns null only when the room or match doesn't exist.
// Which judge actually decides a ranked 1v1.
//
//   "shadow" (default) — the model still decides, but the rubric's answer is
//                        computed and recorded alongside so the two can be
//                        compared on real matches before anything changes.
//   "rubric"           — the rubric decides and the model only writes the
//                        sentence, matching how Arena has always worked.
//
// Deliberately a runtime switch rather than a deploy: this changes how ranked
// ELO is awarded, so it should be flippable the moment the agreement numbers
// say it is safe, and flippable BACK without a rollback.
const RANKED_JUDGE = (process.env.RANKED_JUDGE ?? "shadow") === "rubric" ? "rubric" : "shadow";

interface RubricVerdict {
  winnerId: string | null;
  scoreA: number | null; scoreB: number | null;
  claimsA: number; claimsB: number;
  margin: number | null;
}

// What the rubric says about a match: mean claim score per side, exactly the
// aggregation the Arena judge uses (services/debateBot.ts) and — since the bar
// moved off SUM — the same number the persuasion bar is drawn from.
async function rubricVerdictFor(roomId: string, challengerId: string, challengedId: string): Promise<RubricVerdict> {
  const rows = await prisma.$queryRawUnsafe<{ claimantId: string; avg: number; n: bigint }[]>(
    `SELECT "claimantId", AVG(score)::float8 AS avg, COUNT(*) AS n FROM "Claim"
      WHERE "roomId" = $1 AND score IS NOT NULL AND status IN ('SUPPORTED','CONTESTED','REFUTED')
      GROUP BY "claimantId"`, roomId,
  ).catch(() => [] as any[]);
  const pick = (id: string) => rows.find(r => r.claimantId === id);
  const a = pick(challengerId), b = pick(challengedId);
  const scoreA = a ? Math.round(Number(a.avg) * 10) / 10 : null;
  const scoreB = b ? Math.round(Number(b.avg) * 10) / 10 : null;
  // No winner unless BOTH sides have something scored — otherwise the rubric
  // would hand a win to whoever happened to get evaluated first.
  const winnerId = scoreA != null && scoreB != null
    ? (scoreA === scoreB ? null : scoreA > scoreB ? challengerId : challengedId)
    : null;
  return {
    winnerId, scoreA, scoreB,
    claimsA: Number(a?.n ?? 0), claimsB: Number(b?.n ?? 0),
    margin: scoreA != null && scoreB != null ? Math.round(Math.abs(scoreA - scoreB) * 10) / 10 : null,
  };
}

// Record what each judge said, so the switch is made on evidence rather than
// on a hunch. Written for every judged 1v1 regardless of which one is live.
async function recordJudgeShadow(roomName: string, live: string | null, r: RubricVerdict, mode: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "JudgeShadow" ("roomName","liveWinnerId","rubricWinnerId","agreed","scoreA","scoreB","claimsA","claimsB","mode")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT ("roomName") DO NOTHING`,
    roomName, live, r.winnerId,
    r.winnerId == null || live == null ? null : r.winnerId === live,
    r.scoreA, r.scoreB, r.claimsA, r.claimsB, mode,
  ).catch(() => { /* measurement must never fail a match */ });
}

// ─── Named moments ───────────────────────────────────────────────────────────
// What made a round worth retelling, worked out once when it's decided and
// kept on the match: the result card and the tape headline them. Only for a
// round decided on its merits — settled on the bar or by the judge; a walkout
// isn't a comeback.
//   comeback  — the winner was at 30% or less on the bar at some point
//   clutch    — the lead changed hands on the last exchange
//   upset     — the winner was rated 100+ below the loser going in
//   flawless  — every one of the winner's claims (3 or more) was supported
//   landslide — the winner finished at 75% or more, without needing a comeback
export interface MatchMoment { key: "comeback" | "clutch" | "upset" | "flawless" | "landslide"; title: string; detail: string }
const COMEBACK_AT = 0.30, LANDSLIDE_AT = 0.75, UPSET_GAP = 100, FLAWLESS_MIN = 3;

async function computeMatchMoments(
  roomName: string, roomDbId: string, winnerId: string,
  ratings: { winnerBefore: number; loserBefore: number },
): Promise<MatchMoment[]> {
  const out: MatchMoment[] = [];
  try {
    const [prop] = await prisma.$queryRawUnsafe<{ sideA: string; priceA: number }[]>(
      `SELECT "sideA", "priceA" FROM "MatchProposition" WHERE "roomName" = $1 LIMIT 1`, roomName);
    if (prop) {
      const winnerIsA = (JSON.parse(prop.sideA) as string[]).includes(winnerId);
      const share = (pA: number) => (winnerIsA ? pA : 1 - pA);
      // The Tape (one point per exchange), then where the bar finished.
      const tape = await prisma.$queryRawUnsafe<{ priceA: number }[]>(
        `SELECT "priceA" FROM "MatchPropositionPoint" WHERE "roomName" = $1 ORDER BY exchange ASC, id ASC`, roomName);
      const series = [...tape.map((t) => share(Number(t.priceA))), share(Number(prop.priceA))];
      const low = Math.min(...series);
      const final = series[series.length - 1];
      if (low <= COMEBACK_AT && final > 0.5) {
        out.push({ key: "comeback", title: `Comeback from ${Math.round(low * 100)}%`, detail: "Was losing badly on the bar, and won." });
      }
      // Clutch: behind on the last recorded exchange before the end, ahead at it.
      const points = tape.map((t) => share(Number(t.priceA)));
      if (points.length >= 2 && points[points.length - 2] < 0.5 && points[points.length - 1] > 0.5) {
        out.push({ key: "clutch", title: "Clutch", detail: "Took the lead on the final exchange." });
      }
      if (final >= LANDSLIDE_AT && !out.some((m) => m.key === "comeback")) {
        out.push({ key: "landslide", title: `Landslide · ${Math.round(final * 100)}%`, detail: "Finished far ahead on the bar." });
      }
    }
    const gap = ratings.loserBefore - ratings.winnerBefore;
    if (gap >= UPSET_GAP) {
      out.push({ key: "upset", title: "Upset", detail: `Beat a player rated ${gap} higher.` });
    }
    const [c] = await prisma.$queryRawUnsafe<{ n: number; held: number }[]>(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE status = 'SUPPORTED')::int AS held
         FROM "Claim" WHERE "roomId" = $1 AND "claimantId" = $2 AND status <> 'PENDING'`, roomDbId, winnerId);
    if (c && c.n >= FLAWLESS_MIN && c.held === c.n) {
      out.push({ key: "flawless", title: "Flawless", detail: `All ${c.n} claims held up.` });
    }
  } catch (e) { console.error("[moments]", e); }   // a missing headline must never fail a settle
  const order: MatchMoment["key"][] = ["comeback", "clutch", "upset", "flawless", "landslide"];
  return out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
}

const parseMoments = (raw: unknown): MatchMoment[] => {
  try { const v = typeof raw === "string" ? JSON.parse(raw) : raw; return Array.isArray(v) ? v : []; } catch { return []; }
};

// opts.moments: whether this result was decided on the merits. Defaults to
// "the judge decided" (no forced winner); the bar settle passes true, and a
// forfeit leaves it off.
async function completeCompetitiveMatch(roomName: string, forcedWinner?: string, forcedVerdict?: string, opts: { moments?: boolean } = {}): Promise<any | null> {
  {
    // Idempotent: return existing result
    const existing = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "CompetitiveMatch" WHERE "roomName" = $1 AND status = 'complete' LIMIT 1`, roomName,
    );
    if (existing.length > 0) {
      const m = existing[0];
      return {
        winnerId: m.winnerId, verdict: m.verdict,
        challengerEloChange: (m.challengerEloAfter ?? m.challengerEloBefore) - m.challengerEloBefore,
        challengedEloChange: (m.challengedEloAfter ?? m.challengedEloBefore) - m.challengedEloBefore,
        challengerEloAfter: m.challengerEloAfter, challengedEloAfter: m.challengedEloAfter,
        challengerId: m.challengerId, challengedId: m.challengedId,
        moments: parseMoments(m.moments),
      };
    }

    // Fetch match
    const matches = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "CompetitiveMatch" WHERE "roomName" = $1 LIMIT 1`, roomName,
    );
    if (matches.length === 0) return null;
    const match = matches[0];

    // Single-flight: for a client-driven competitive match (status 'active'),
    // every debater's browser may POST /complete at the same instant and each
    // would otherwise run the ~1-2s judge and write ELO. Take the match with one
    // atomic transition; the losers wait for and return the winner's stored
    // result. Rapid/forfeit settle paths pre-claim the round to 'closing', so
    // status is not 'active'/'judging' here and they skip this and proceed.
    if (match.status === "active" || match.status === "judging") {
      const claimed = await prisma.$executeRawUnsafe(
        `UPDATE "CompetitiveMatch" SET status='judging' WHERE "roomName"=$1 AND status='active'`, roomName,
      );
      if (claimed !== 1) {
        for (let i = 0; i < 25; i++) {
          await new Promise((r) => setTimeout(r, 200));
          const done = await prisma.$queryRawUnsafe<any[]>(
            `SELECT * FROM "CompetitiveMatch" WHERE "roomName"=$1 AND status='complete' LIMIT 1`, roomName,
          );
          if (done.length) {
            const m = done[0];
            return {
              winnerId: m.winnerId, verdict: m.verdict,
              challengerEloChange: (m.challengerEloAfter ?? m.challengerEloBefore) - m.challengerEloBefore,
              challengedEloChange: (m.challengedEloAfter ?? m.challengedEloBefore) - m.challengedEloBefore,
              challengerEloAfter: m.challengerEloAfter, challengedEloAfter: m.challengedEloAfter,
              challengerId: m.challengerId, challengedId: m.challengedId,
            };
          }
        }
        return null;   // winner still completing; the client also gets the matchComplete socket broadcast
      }
    }

    // Fetch room messages for transcript
    const roomRows = await prisma.room.findUnique({ where: { name: roomName }, select: { id: true } });
    if (!roomRows) return null;

    const messages = await prisma.message.findMany({
      where: { roomId: roomRows.id },
      include: { user: { select: { id: true, username: true } } },
      orderBy: { createdAt: "asc" },
      take: 40,
    });

    const transcript = messages
      .map(m => `${m.user?.username ?? "User"}: ${transcriptText(m.content)}`)
      .join("\n");

    // The real proposition lives in Room.matchConfig — a raw column, so Prisma's
    // select can't reach it. Falling back to the first message is a poor guess:
    // it's whatever the opener happened to type.
    let proposition = "";
    try {
      const cfgRows = await prisma.$queryRawUnsafe<{ matchConfig: string | null }[]>(
        `SELECT "matchConfig" FROM "Room" WHERE name = $1`, roomName,
      );
      const cfg = cfgRows[0]?.matchConfig ? JSON.parse(cfgRows[0].matchConfig) : null;
      if (typeof cfg?.topic === "string") proposition = cfg.topic;
    } catch { /* fall back to the transcript below */ }
    if (!proposition) proposition = transcript.split("\n")[0] ?? "";

    let winnerId = forcedWinner ?? match.challengerId;
    let verdict = "The debate was inconclusive.";
    // The model's own pick, if it gave a valid one. Without it, winnerId above
    // is just the challenger — and a failed judge call used to settle the match
    // that way, rating and all.
    let modelWinner: string | null = null;

    if (forcedWinner) {
      // The winner is already decided — by forfeit, or by leading the bar when
      // a Rapid Fire round ended. Don't ask the judge: it burns a call and
      // returns a verdict about who argued better, which reads as a
      // contradiction next to a winner decided some other way.
      verdict = forcedVerdict ?? "Won by forfeit — the other debater left the debate.";
    } else {
      const Anthropic = (await import("@anthropic-ai/sdk")).default;
      const anthropic = new Anthropic();
      try {
        const judgePrompt =
          `You are an impartial debate judge. One debater (ID: ${match.challengerId}) argued ${match.challengerStance} the proposition: "${proposition}". ` +
          `The other (ID: ${match.challengedId}) argued ${match.challengedStance}. ` +
          `Based on logic, evidence quality, and persuasion, decide who argued better. ` +
          `Return ONLY valid JSON: {"winnerId":"${match.challengerId}" or "${match.challengedId}","verdict":"one concise sentence"}\n\nTranscript:\n${transcript}`;
        const response = await anthropic.messages.create({
          model: "claude-haiku-4-5",
          max_tokens: 150,
          messages: [{ role: "user", content: judgePrompt }],
        });
        const raw = response.content[0].type === "text" ? response.content[0].text.trim() : "";
        const parsed = JSON.parse(firstJsonObject(raw) ?? raw);
        if (parsed.winnerId === match.challengerId || parsed.winnerId === match.challengedId) {
          winnerId = modelWinner = parsed.winnerId;
        }
        if (modelWinner && typeof parsed.verdict === "string" && parsed.verdict) verdict = parsed.verdict;
      } catch (e) {
        console.error("[competitive judge]", e);
      }

      // No pick from the model: the scored claims decide, if both sides have
      // some. If they don't either, nothing is settled — the match goes back to
      // 'active' for the players (or the abandoned-match sweep) to try again.
      if (!modelWinner) {
        const r = await rubricVerdictFor(roomRows.id, match.challengerId, match.challengedId);
        if (!r.winnerId) {
          await prisma.$executeRawUnsafe(
            `UPDATE "CompetitiveMatch" SET status='active' WHERE "roomName"=$1 AND status='judging'`, roomName);
          throw new JudgeUnavailableError();
        }
        winnerId = r.winnerId;
        verdict = `Decided on the scored claims: ${r.scoreA}/100 against ${r.scoreB}/100.`;
      }

      // ── Judge coherence ────────────────────────────────────────────────────
      // The model reads the transcript and never looks at the rubric, so the
      // bar players watch for the whole match has no bearing on who wins under
      // exchanges/time — you cannot form a theory of how to win, and a mode you
      // cannot theorise about can only be played, not mastered.
      //
      // Both answers are computed on every judged match. In "shadow" the model
      // stays authoritative and the rubric is only recorded, so the switch can
      // be made on measured agreement instead of a guess. In "rubric" they swap:
      // the scores decide and the model's sentence is kept as the explanation,
      // which is exactly the Arena arrangement.
      try {
        const r = await rubricVerdictFor(roomRows.id, match.challengerId, match.challengedId);
        // The model's call, not a rubric fallback, is what the comparison is for.
        await recordJudgeShadow(roomName, modelWinner, r, RANKED_JUDGE);
        if (RANKED_JUDGE === "rubric" && r.winnerId) {
          if (r.winnerId !== winnerId) {
            console.log("[judge] rubric overrode model", { roomName, model: winnerId, rubric: r.winnerId, a: r.scoreA, b: r.scoreB });
          }
          winnerId = r.winnerId;
        }
      } catch (e) { console.error("[judge shadow]", e); }
    }

    // Calculate ELO. Provisional competitors (their first few RANKED matches) move
    // with a larger K so they converge toward their true rating quickly instead of
    // grinding up from 1200; Rapid settles on its own ladder at the stable K. K is
    // per-side, so a settled player facing a newcomer isn't yanked around.
    const challengerWon = winnerId === match.challengerId;
    const aBefore = match.challengerEloBefore ?? 1200;
    const bBefore = match.challengedEloBefore ?? 1200;
    let kA = BG_K_STABLE, kB = BG_K_STABLE;
    if (!match.isRapid) {
      const [pa, pb] = await Promise.all([
        battleMatchesPlayed(match.challengerId),
        battleMatchesPlayed(match.challengedId),
      ]);
      kA = pa < BG_PROVISIONAL_MATCHES ? BG_K_PROVISIONAL : BG_K_STABLE;
      kB = pb < BG_PROVISIONAL_MATCHES ? BG_K_PROVISIONAL : BG_K_STABLE;
    }
    const expectedA = 1 / (1 + Math.pow(10, (bBefore - aBefore) / 400));
    const scoreA = challengerWon ? 1 : 0;
    let challengerEloAfter = Math.round(aBefore + kA * (scoreA - expectedA));
    let challengedEloAfter = Math.round(bBefore + kB * ((1 - scoreA) - (1 - expectedA)));

    // A tournament match is a real judged debate that moves NO rating on any
    // ladder. Pro sells the hosting, never the outcome, so a bracket cannot be a
    // way to buy ELO. The before/after are held equal so the tape and history
    // still render, showing a delta of zero rather than a missing number.
    const ranked = !match.tournamentId;
    if (ranked) {
      // Rapid Fire settles on its own ladder — short rounds against strangers
      // shouldn't move the Battle Grounds rating. Column name is derived from a
      // boolean, so it's safe to interpolate.
      const eloCol = match.isRapid ? "rapidElo" : "elo";
      // Apply the CHANGE, not the after-value. The after-value is computed from
      // the rating snapshotted when this match began, so with two matches in
      // flight the second to finish overwrote the first's result — finish an
      // older match after losing a newer one and the loss was gone.
      await prisma.$executeRawUnsafe(`UPDATE "User" SET "${eloCol}" = "${eloCol}" + $1 WHERE id = $2`, challengerEloAfter - aBefore, match.challengerId);
      await prisma.$executeRawUnsafe(`UPDATE "User" SET "${eloCol}" = "${eloCol}" + $1 WHERE id = $2`, challengedEloAfter - bBefore, match.challengedId);
    } else {
      challengerEloAfter = aBefore;
      challengedEloAfter = bBefore;
    }

    const decidedOnMerits = opts.moments ?? !forcedWinner;
    const moments = decidedOnMerits && winnerId
      ? await computeMatchMoments(roomName, roomRows.id, winnerId, {
          winnerBefore: challengerWon ? aBefore : bBefore,
          loserBefore: challengerWon ? bBefore : aBefore,
        })
      : [];

    // Mark match complete
    await prisma.$executeRawUnsafe(
      `UPDATE "CompetitiveMatch" SET status='complete', "winnerId"=$1, verdict=$2,
       "challengerEloAfter"=$3, "challengedEloAfter"=$4, "completedAt"=NOW(), moments=$6
       WHERE "roomName"=$5`,
      winnerId, verdict, challengerEloAfter, challengedEloAfter, roomName, JSON.stringify(moments),
    );

    const payload = {
      moments,
      winnerId, verdict,
      challengerEloChange: challengerEloAfter - (match.challengerEloBefore ?? 1200),
      challengedEloChange: challengedEloAfter - (match.challengedEloBefore ?? 1200),
      challengerEloAfter, challengedEloAfter,
      challengerId: match.challengerId, challengedId: match.challengedId,
    };
    // Broadcast to everyone in the room (spectators + both players) for live verdicts
    io.to(roomName).emit("matchComplete", { isTeam: false, ...payload });

    // Freeze the proposition bar at its final value
    settleProposition(roomName).catch(() => {});

    // Debating counts toward the daily streak, not just chatting.
    for (const uid of [match.challengerId, match.challengedId]) {
      if (uid) bumpDailyStreak(uid).catch(() => {});
    }

    // A bracket match carries its tournament forward: record the winner and, once
    // both halves of a pairing are in, open the next round.
    if (match.tournamentId) {
      advanceTournament(match.tournamentId, roomName, winnerId).catch(() => {});
    }

    return payload;
  }
}

// Settling a match is a privilege of the two people in it.
//
// The /api gate proves the caller is somebody; it does not make them somebody
// in THIS match. Without the check below any signed-in user could post another
// pair's roomName with a forcedWinner and hand out the win — which is also the
// whole of the forfeit / mutual-move-on rules undone, since those only bind the
// people the round is actually between.
//
// The internal Rapid paths (forfeitRapidRound, settleRapidOnBar) call
// completeCompetitiveMatch directly rather than coming back through HTTP, so the
// server can still settle a round nobody is left to settle.
app.post("/api/competitive/complete", aiRouteLimiter, async (req, res) => {
  try {
    const { roomName, forcedWinner } = req.body as { roomName: string; forcedWinner?: string };
    if (!roomName) return res.status(400).json({ error: "roomName required" });

    const caller = actorId(req)!;
    const partyRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT "challengerId", "challengedId", status, "isRapid" FROM "CompetitiveMatch" WHERE "roomName" = $1 LIMIT 1`, roomName,
    );
    if (partyRows.length === 0) return res.status(404).json({ error: "Match not found" });
    const { challengerId, challengedId, status, isRapid } = partyRows[0];
    if (caller !== challengerId && caller !== challengedId) {
      return res.status(403).json({ error: "Only a debater in this match can complete it" });
    }
    // A Rapid round ends only by its own rules — both moving on, End now within
    // its limits, or leaving — each of which settles on the bar or forfeits on
    // the server. Through here a player could call the AI judge mid-round (or
    // mid-settle, overriding the bar), or forfeit to an alt with no messages.
    if (isRapid) return res.status(409).json({ error: "Rapid rounds end by moving on together, End now, or leaving." });
    // Nor is a voided match (abandoned, too short) a thing to judge later, or
    // one already being settled.
    if (status !== "active" && status !== "judging" && status !== "complete") {
      return res.status(409).json({ error: "This match is over." });
    }

    // forcedWinner exists to say "I'm walking, give it to them". So the only
    // winner you may name is your OPPONENT. Being in the match is not licence to
    // award yourself the round and skip the judge — without this, a participant
    // could still take any match they were losing.
    if (forcedWinner !== undefined) {
      const opponent = caller === challengerId ? challengedId : challengerId;
      if (forcedWinner !== opponent) {
        return res.status(403).json({ error: "You can only forfeit to your opponent, not declare a winner" });
      }
    }

    const payload = await completeCompetitiveMatch(roomName, forcedWinner);
    if (!payload) return res.status(404).json({ error: "Match not found" });
    res.json(payload);
  } catch (e) {
    if (e instanceof JudgeUnavailableError) {
      return res.status(503).json({ error: "The judge couldn't reach a decision — try again in a moment.", code: "judge_unavailable" });
    }
    console.error("[competitive complete]", e);
    res.status(500).json({ error: "Failed to complete match" });
  }
});

// GET /api/competitive/match/:roomName — fetch match result
app.get("/api/competitive/match/:roomName", async (req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "CompetitiveMatch" WHERE "roomName" = $1 LIMIT 1`, req.params.roomName,
    );
    if (rows.length === 0) return res.status(404).json({ error: "Not found" });
    res.json(rows[0]);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// The tape — everything needed to review a finished match.
//
// A ranked match used to leave behind one italic sentence and an ELO delta,
// while the app quietly scored a four-dimension rubric on every single message
// and threw the result away. This hands it back: the bar's trajectory, every
// claim with its scores and the evaluator's reasoning, the per-dimension
// head-to-head, and where the match actually turned.
//
// Finished matches only. Mid-match the Scores panel already shows the live
// rubric; a "review" of a running debate is just a second scoreboard.
app.get("/api/match/:roomName/tape", heavyReadLimiter, async (req, res) => {
  const roomName = String(req.params.roomName);
  try {
    const mRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "CompetitiveMatch" WHERE "roomName" = $1 LIMIT 1`, roomName);
    const match = mRows[0];
    if (!match) return res.status(404).json({ error: "No such match." });
    if (match.status === "active" || match.status === "closing") {
      return res.status(409).json({ error: "That match is still in progress.", code: "in_progress" });
    }

    const room = await prisma.room.findUnique({
      where: { name: roomName },
      select: { id: true, isPrivate: true, creatorId: true, createdAt: true },
    });
    if (!room) return res.status(404).json({ error: "No such match." });
    if (room.isPrivate && !(await restUserInRoom(actorId(req), room))) {
      return res.status(403).json({ error: "You don't have access to this match." });
    }

    const [ticks, claims, names, prop] = await Promise.all([
      prisma.$queryRawUnsafe<{ exchange: number; priceA: number; at: Date }[]>(
        `SELECT "exchange", "priceA"::float8 AS "priceA", "at" FROM "MatchPropositionPoint"
          WHERE "roomName" = $1 ORDER BY "exchange" ASC, "id" ASC`, roomName),
      prisma.$queryRawUnsafe<any[]>(
        `SELECT c.id, c."messageId", c."claimantId", c.text, c.status,
                c.verdict AS reasoning, c.relevance, c.evidence, c.logic, c.impact, c.score, c."createdAt"
           FROM "Claim" c WHERE c."roomId" = $1 AND c.status <> 'PENDING'
          ORDER BY c."createdAt" ASC`, room.id),
      prisma.$queryRawUnsafe<{ id: string; username: string }[]>(
        `SELECT id, username FROM "User" WHERE id = ANY($1::text[])`,
        [match.challengerId, match.challengedId]),
      prisma.$queryRawUnsafe<{ labelA: string; labelB: string; sideA: string }[]>(
        `SELECT "labelA", "labelB", "sideA" FROM "MatchProposition" WHERE "roomName" = $1 LIMIT 1`, roomName),
    ]);

    const nameOf = (id: string) => names.find(n => n.id === id)?.username ?? "Former member";

    // Side A of the bar is whoever MatchProposition put there; fall back to the
    // challenger so an older row is still orientable.
    let sideAId: string = match.challengerId;
    try { const a = JSON.parse(prop[0]?.sideA ?? "[]"); if (a[0]) sideAId = a[0]; } catch { /* fall back */ }

    const dims = ["relevance", "evidence", "logic", "impact", "score"] as const;
    const avg = (id: string, k: string) => {
      const mine = claims.filter(c => c.claimantId === id && c[k] != null);
      return mine.length ? Math.round((mine.reduce((t, c) => t + Number(c[k]), 0) / mine.length) * 10) / 10 : null;
    };
    const sideStats = (id: string) => ({
      userId: id, username: nameOf(id),
      claims: claims.filter(c => c.claimantId === id).length,
      ...Object.fromEntries(dims.map(d => [d, avg(id, d)])),
    });

    // Where it turned: the largest single-exchange move. Reported WITH the claims
    // from that exchange, so the swing can be read rather than trusted — the bar
    // is a function of evaluator scores, and a confident arrow pointing at a noisy
    // score would be worse than no arrow at all.
    let biggestSwing: any = null;
    for (let i = 1; i < ticks.length; i++) {
      const delta = ticks[i].priceA - ticks[i - 1].priceA;
      if (!biggestSwing || Math.abs(delta) > Math.abs(biggestSwing.delta)) {
        biggestSwing = { exchange: ticks[i].exchange, delta, from: ticks[i - 1].priceA, to: ticks[i].priceA, at: ticks[i].at };
      }
    }
    if (biggestSwing) {
      const since = ticks.find(t => t.exchange === biggestSwing.exchange - 1)?.at ?? room.createdAt;
      biggestSwing.claims = claims
        .filter(c => new Date(c.createdAt) > new Date(since) && new Date(c.createdAt) <= new Date(biggestSwing.at))
        .map(c => ({ ...c, claimantName: nameOf(c.claimantId) }));
    }

    const other = sideAId === match.challengerId ? match.challengedId : match.challengerId;
    res.json({
      match: {
        roomName, status: match.status,
        winnerId: match.winnerId ?? null,
        verdict: match.verdict ?? null,
        completedAt: match.completedAt ?? null,
        categoryLabel: match.categoryId ? categoryLabel(match.categoryId) : null,
        // Which mode this was. The tape is shared, so without it the page sends
        // a rapid player "back" to Battle Grounds, which they were never in.
        isRapid: !!match.isRapid,
        // A bracket match's way back is its bracket, not Battle Grounds.
        tournamentId: match.tournamentId ?? null,
        // The round's named moments, for the tape's headline.
        moments: parseMoments(match.moments),
      },
      sideA: { ...sideStats(sideAId), label: prop[0]?.labelA ?? nameOf(sideAId) },
      sideB: { ...sideStats(other), label: prop[0]?.labelB ?? nameOf(other) },
      // Empty for every match played before tick capture shipped. The client says
      // so, rather than drawing a flat line that implies nothing happened.
      trajectory: ticks.map(t => ({ exchange: t.exchange, priceA: t.priceA })),
      claims: claims.map(c => ({ ...c, claimantName: nameOf(c.claimantId) })),
      biggestSwing,
    });
  } catch (e) {
    console.error("[GET /api/match/tape]", e);
    res.status(500).json({ error: "Couldn't load the tape." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Rapid Fire — queued 1v1 against whoever's waiting
//
// Join the pool with a category (or nothing, meaning any). The pairing routine
// takes the longest-waiting compatible opponent, picks a topic from the agreed
// category, and deals opposing stances — you can't take a side on a topic you
// haven't seen yet, so the server assigns them.
//
// The round is a normal comp- room: same client rendering, same proposition
// bar. It differs in that the topic and stances are dealt rather than chosen,
// it settles on a separate ELO ladder, and it has NO automatic end — it runs
// until someone moves on or leaves, and whoever leads the bar takes it. Below
// RAPID_MIN_MESSAGES a side the round is voided instead: the bar scores claims,
// and it only moves once both sides have spoken, so an early exit has nothing
// to read a winner from.
// ═══════════════════════════════════════════════════════════════════════════
const RAPID_MIN_MESSAGES = 3;              // per side, before a leave can decide a winner
const RAPID_LOCK_KEY = 8123407;            // advisory lock id — serialises pairing

// Who has offered to end each round. Both sides have to press it: the first
// press is an offer, the second is agreement, and only then does the bar
// decide. Deliberately in memory — a round doesn't outlive a restart anyway,
// and a stale offer is worse than no offer. Cleared on every path a round can
// end by, or it leaks a set per abandoned room.
const rapidMoveOnVotes = new Map<string, Set<string>>();

// How long settling waits for verdicts still pending when both sides agree to
// end. Bounded: a claim whose evaluation failed stays PENDING forever.
const RAPID_VERDICT_WAIT_MS = 8000;

// userId -> the pending forfeit for a player whose last socket dropped.
const rapidDisconnects = new Map<string, ReturnType<typeof setTimeout>>();
const RAPID_RECONNECT_GRACE_MS = 15_000;

// Ending a round without the other side's agreement ("End now"). It settles on
// the bar exactly as a mutual move-on would, so it is limited: it opens once
// both sides have made the message floor (and only on your turn — they have
// answered your last point), or when the opponent has gone quiet on their turn.
// Ends against an opponent who is still arguing are capped per day; ending on
// someone who has stopped replying isn't abuse, so it doesn't count.
const RAPID_QUIET_MS = 2 * 60_000;
const RAPID_FORCE_END_DAILY = 3;

interface RapidPairing {
  roomName: string;
  topic: string;
  categoryId: string;
  propositionId: string;
  a: { userId: string; stance: string };
  b: { userId: string; stance: string };
}

// Add the user to the pool and pair them against someone who actually
// disagrees with them.
//
// This used to match on CATEGORY and then deal each side with a coin flip, so
// two people who might well have agreed were assigned random halves of a random
// claim. Nobody argued what they believed, which is the opposite of the point.
// The deck exists so this query has something real to work with: it pairs on a
// proposition the two of them genuinely hold opposite views on.
//
// Preference order:
//   1. Comparable conviction. A zealot against someone mildly curious is a
//      miserable round for both, however opposed they are.
//   2. Comparable rating, bucketed — a preference, not a filter, because a hard
//      band on a thin queue just means nobody ever matches.
//   3. Longest wait, so the queue stays fair once quality is equal.
//
// The whole thing runs under a transaction-scoped advisory lock. Without it two
// simultaneous joiners can each insert, each fail to see the other's uncommitted
// row, and both sit waiting with nobody left to pair them. Pairing is rare
// enough that serialising it costs nothing.
async function joinRapidQueue(userId: string, categoryId: string | null): Promise<RapidPairing | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${RAPID_LOCK_KEY})`);

    await tx.$executeRawUnsafe(
      `INSERT INTO "DebateQueue" ("userId","categoryId") VALUES ($1,$2)
       ON CONFLICT ("userId") DO UPDATE SET "categoryId" = $2, "joinedAt" = NOW()`,
      userId, categoryId,
    );

    // Each side's category preference, where they named one, must be satisfied
    // by the claim itself — not merely by the two of them having asked for the
    // same thing.
    const rows = await tx.$queryRawUnsafe<{
      opponentId: string; propositionId: string; text: string;
      categoryId: string; myStance: string; opStance: string;
    }[]>(
      `SELECT q."userId"        AS "opponentId",
              p."id"            AS "propositionId",
              p."text"          AS "text",
              p."categoryId"    AS "categoryId",
              me."stance"       AS "myStance",
              op."stance"       AS "opStance"
       FROM "DebateQueue" q
       JOIN "UserBelief" op   ON op."userId" = q."userId" AND op."stance" <> 'skip'
       JOIN "UserBelief" me   ON me."propositionId" = op."propositionId"
                             AND me."userId" = $1 AND me."stance" <> 'skip'
       JOIN "Proposition" p   ON p."id" = op."propositionId" AND p."status" = 'live'
       JOIN "User" mu         ON mu."id" = $1
       JOIN "User" ou         ON ou."id" = q."userId"
       WHERE q."userId" <> $1
         AND me."stance" <> op."stance"
         AND ($2::text IS NULL OR p."categoryId" = $2::text)
         AND (q."categoryId" IS NULL OR p."categoryId" = q."categoryId")
       ORDER BY ABS(COALESCE(me."confidence",1) - COALESCE(op."confidence",1)) ASC,
                ABS(mu."rapidElo" - ou."rapidElo") / 100 ASC,
                q."joinedAt" ASC
       LIMIT 1`,
      userId, categoryId,
    );
    if (!rows.length) return null;
    const m = rows[0];

    await tx.$executeRawUnsafe(`DELETE FROM "DebateQueue" WHERE "userId" = ANY($1::text[])`, [userId, m.opponentId]);

    // No coin flip: each of them argues the side they already hold. Agreeing
    // with the claim is the affirmative.
    const sideOf = (stance: string) => (stance === "agree" ? "affirmative" : "negative");
    return {
      roomName: `comp-q${Date.now().toString(36).slice(-5)}-${Math.random().toString(36).slice(2, 7)}`,
      topic: m.text,
      categoryId: m.categoryId,
      propositionId: m.propositionId,
      a: { userId, stance: sideOf(m.myStance) },
      b: { userId: m.opponentId, stance: sideOf(m.opStance) },
    };
  });
}

async function leaveRapidQueue(userId: string): Promise<void> {
  try {
    await prisma.$executeRawUnsafe(`DELETE FROM "DebateQueue" WHERE "userId" = $1`, userId);
  } catch (e) { console.error("[leaveRapidQueue]", e); }
}

// Build the room for a pairing and tell both players. Mirrors the challenge
// accept path, minus the Challenge row — there was never a challenge.
async function startRapidMatch(p: RapidPairing): Promise<void> {
  const ids = [p.a.userId, p.b.userId];
  const users = await prisma.$queryRawUnsafe<{ id: string; username: string; rapidElo: number }[]>(
    `SELECT id, username, "rapidElo" FROM "User" WHERE id = ANY($1::text[])`, ids,
  );
  const nameOf = (id: string) => users.find((u) => u.id === id)?.username ?? "Debater";
  const eloOf = (id: string) => Number(users.find((u) => u.id === id)?.rapidElo ?? 1200);

  const matchConfig = JSON.stringify({
    isCompetitive: true,
    isRapid: true,
    challengerId: p.a.userId,
    challengedId: p.b.userId,
    challengerStance: p.a.stance,
    challengedStance: p.b.stance,
    topic: p.topic,
    categoryId: p.categoryId,
    // Which claim this round is about. The post-round "did your position move?"
    // needs it, and it's the link back to the deck.
    propositionId: p.propositionId,
    // "manual" matches none of the client's auto-judge effects, so nothing ends
    // the round but a player leaving.
    type: "manual",
  });

  // No creator. Room powers — kick, turn-taking mode, stances, moderation,
  // delete — are gated on creatorId, so making the challenger the "owner"
  // handed one debater the means to kick or gag the other mid-round.
  const room = await prisma.room.create({ data: { name: p.roomName, isPrivate: false } } as any);
  await prisma.$executeRawUnsafe(`UPDATE "Room" SET "matchConfig" = $1 WHERE "id" = $2`, matchConfig, room.id);
  await prisma.roomMember.createMany({ data: ids.map((userId) => ({ userId, roomId: room.id })) } as any);

  await prisma.$executeRawUnsafe(
    // categoryId/propositionId are denormalised here, not read back from
    // matchConfig later: deleting the room destroys matchConfig while this row
    // survives, which would silently erase the category history.
    `INSERT INTO "CompetitiveMatch"
       ("id","challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName","challengerEloBefore","challengedEloBefore","isRapid","categoryId","propositionId")
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,$10)`,
    null, p.a.userId, p.b.userId, p.a.stance, p.b.stance, p.roomName, eloOf(p.a.userId), eloOf(p.b.userId),
    p.categoryId ?? null, p.propositionId ?? null,
  );

  try {
    await createProposition({
      roomName: p.roomName, matchType: "1v1",
      sideA: [p.a.userId], sideB: [p.b.userId],
      labelA: nameOf(p.a.userId), labelB: nameOf(p.b.userId),
    });
  } catch (e) { console.error("[proposition rapid]", e); }

  for (const side of [p.a, p.b]) {
    const opponent = side.userId === p.a.userId ? p.b : p.a;
    for (const sid of userSockets.get(side.userId) ?? []) {
      io.to(sid).emit("rapidMatchFound", {
        roomName: p.roomName,
        topic: p.topic,
        stance: side.stance,
        opponent: nameOf(opponent.userId),
        minMessages: RAPID_MIN_MESSAGES,
      });
    }
  }
}

// Claim the sole right to end a rapid round.
//
// Every way a round can end — a forfeit, a mutual move-on that settles on the
// bar, and the void sub-paths of both — has to pass through here first. It
// flips status 'active' -> 'closing' in one conditional UPDATE, so of any number
// of concurrent enders exactly one gets rowcount 1 and proceeds; the rest get 0
// and go home.
//
// This replaces a claim-by-winnerId that only forfeit did. That was not enough:
// the win paths could claim a winner, but the VOID paths have no winner to
// claim with, so a forfeit and a bar-settle could each believe they owned the
// round and race two contradictory outcomes (opposite winners, or a void racing
// a completion) into completeCompetitiveMatch, whose idempotency guard is an
// unlocked read-then-write. A single status transition is the one gate they all
// share.
async function claimRapidRound(roomName: string): Promise<boolean> {
  const n = await prisma.$executeRawUnsafe(
    `UPDATE "CompetitiveMatch" SET status='closing'
     WHERE "roomName"=$1 AND status='active' AND "isRapid"=TRUE`,
    roomName,
  );
  return n === 1;
}

// Discard a round nobody can be judged on. Leaves no result and no ELO, so
// walking out early gains you nothing and costs the other side nothing.
//
// Only ever reached after claimRapidRound has moved the round to 'closing', so
// it matches that — 'active' is kept too so the function stays correct if it's
// ever called on an unclaimed round.
async function voidRapidRound(roomName: string, reason: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `UPDATE "CompetitiveMatch" SET status='void', "completedAt"=NOW() WHERE "roomName"=$1 AND status IN ('active','closing')`,
    roomName,
  );
  await prisma.$executeRawUnsafe(
    `UPDATE "MatchProposition" SET status='settled', "settledAt"=NOW() WHERE "roomName"=$1`,
    roomName,
  );
  exchangeTracker.delete(roomName);
  rapidMoveOnVotes.delete(roomName);
  io.to(roomName).emit("rapidRoundVoided", { roomName, reason });
}

// A round ends on the bar when both players press "move on", or when one of
// them ends it alone under the limits in rapidForceEndCheck (`forced`). Either
// way whoever leads takes it; dead level, or short of the message floor, and
// it's voided.
async function settleRapidOnBar(roomName: string, forced?: { by: string; reason: "active" | "quiet" }): Promise<void> {
  try {
    const state = await loadActiveRapid(roomName);
    if (!state) return;
    const { match } = state;

    // Take the round before touching anything. A forfeit racing this settle
    // would otherwise reach completeCompetitiveMatch alongside it with a
    // different winner.
    if (!(await claimRapidRound(roomName))) return;

    let endedBy = "";
    if (forced) {
      await prisma.$executeRawUnsafe(
        `UPDATE "CompetitiveMatch" SET "forcedEndBy"=$2, "forcedEndReason"=$3, "forcedEndAt"=NOW() WHERE "roomName"=$1`,
        roomName, forced.by, forced.reason,
      );
      const names = await prisma.$queryRawUnsafe<{ id: string; username: string }[]>(
        `SELECT id, username FROM "User" WHERE id = ANY($1::text[])`, [match.challengerId, match.challengedId],
      );
      const nameOf = (id: string) => names.find((n) => n.id === id)?.username ?? "A debater";
      const other = forced.by === match.challengerId ? match.challengedId : match.challengerId;
      endedBy = forced.reason === "quiet"
        ? `${nameOf(other)} stopped replying, so ${nameOf(forced.by)} ended the round.`
        : `${nameOf(forced.by)} ended the round without ${nameOf(other)}'s agreement.`;
    }
    const howItEnded = forced ? endedBy : "You both agreed to move on.";

    if (await rapidBelowFloor(state)) {
      await voidRapidRound(roomName, `${forced ? `${endedBy} ` : ""}The round ended before ${RAPID_MIN_MESSAGES} messages each — no result.`);
      return;
    }

    // Judging takes a second or two per message, so whatever was said last is
    // usually still PENDING when the second "move on" lands — and the bar only
    // reads judged claims, so the closing argument never counted. The round is
    // already 'closing' (claimed above), which stops new messages; wait,
    // boundedly, for the ones in flight, and tell both sides why it's paused.
    io.to(roomName).emit("rapidSettling", { roomName });
    await waitForVerdicts(state.roomId, RAPID_VERDICT_WAIT_MS);

    // Bring the bar up to date before reading a leader off it.
    await recomputePropositionBar(roomName);
    const propRows = await prisma.$queryRawUnsafe<{ priceA: number }[]>(
      `SELECT "priceA" FROM "MatchProposition" WHERE "roomName"=$1 LIMIT 1`, roomName,
    );
    const priceA = Number(propRows[0]?.priceA ?? 0.5);

    if (Math.abs(priceA - 0.5) < TIE_EPSILON) {
      await voidRapidRound(roomName, `${howItEnded} The bar was dead level — no result.`);
      return;
    }

    // sideA of the proposition is the challenger (see startRapidMatch).
    const winnerId = priceA > 0.5 ? match.challengerId : match.challengedId;
    const lead = Math.round((winnerId === match.challengerId ? priceA : 1 - priceA) * 100);
    await completeCompetitiveMatch(
      roomName, winnerId,
      forced
        ? `${endedBy} The leader on the bar takes it, at ${lead}%.`
        : `Ahead on the proposition bar at ${lead}% when you both agreed to move on.`,
      { moments: true },   // won on the bar: a real result, worth headlining
    ).catch(() => null);
  } catch (e) { console.error("[settleRapidOnBar]", e); }
}

// Someone walked out. They lose.
//
// This used to hand the win to whoever led the bar REGARDLESS of who left —
// the leaver only changed the wording of the verdict. So the optimal play was
// to bail the instant you were ahead, which banks a win and teaches exactly the
// reflex this site exists to break. You cannot take a round by leaving it: to
// win on the bar you have to hold your lead until your opponent agrees it's
// over.
//
// Below the message floor it's still a void — walking out of a round nobody
// argued gains nothing and costs the other side nothing, and that's also what
// protects someone whose connection drops in the first ten seconds.
async function forfeitRapidRound(roomName: string, leaverId: string): Promise<void> {
  try {
    const state = await loadActiveRapid(roomName);
    if (!state) return;
    const { match } = state;

    // Take the round first. Two simultaneous disconnects, or a disconnect
    // racing a bar-settle, would otherwise both reach completeCompetitiveMatch
    // — and because the winner here is derived from WHO LEFT, the two callers
    // compute OPPOSITE winners and race four absolute ELO writes. The claim lets
    // exactly one through.
    if (!(await claimRapidRound(roomName))) return;

    if (await rapidBelowFloor(state)) {
      await voidRapidRound(roomName, `The round ended before ${RAPID_MIN_MESSAGES} messages each — no result.`);
      return;
    }

    const winnerId = leaverId === match.challengerId ? match.challengedId : match.challengerId;
    await completeCompetitiveMatch(
      roomName, winnerId,
      "The other debater left the round. Leaving forfeits, whatever the bar said.",
    ).catch(() => null);
  } catch (e) { console.error("[forfeitRapidRound]", e); }
}

async function waitForVerdicts(roomId: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS n FROM "Claim" WHERE "roomId" = $1 AND status = 'PENDING'`, roomId,
    );
    if (!rows[0]?.n) return;
    await new Promise((r) => setTimeout(r, 400));
  }
}

// Whose turn it is in a Rapid round. A round reads like a comment thread: the
// side arguing FOR opens, then the two alternate, each reply answering the one
// before. Derived from the transcript itself rather than kept in memory, so it
// survives a restart and can't drift from what's on screen.
interface RapidTurn { turnOf: string; lastAuthorId: string | null; lastAt: Date; counts: Record<string, number> }
async function rapidTurn(match: any, roomId: string, db: any = prisma): Promise<RapidTurn> {
  const a = match.challengerId as string, b = match.challengedId as string;
  const opener = match.challengedStance === "affirmative" && match.challengerStance !== "affirmative" ? b : a;
  const rows = await db.$queryRawUnsafe(
    `SELECT "userId", "createdAt" FROM "Message"
      WHERE "roomId" = $1 AND "userId" = ANY($2::text[]) AND "deletedAt" IS NULL
      ORDER BY "createdAt" DESC, id DESC`,
    roomId, [a, b],
  ) as { userId: string; createdAt: Date }[];
  const counts: Record<string, number> = { [a]: 0, [b]: 0 };
  for (const r of rows) counts[r.userId] = (counts[r.userId] ?? 0) + 1;
  const last = rows[0] ?? null;
  return {
    turnOf: last ? (last.userId === a ? b : a) : opener,
    lastAuthorId: last?.userId ?? null,
    lastAt: last?.createdAt ?? new Date(match.createdAt ?? Date.now()),
    counts,
  };
}

async function rapidForceEndsToday(userId: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(*)::int AS n FROM "CompetitiveMatch"
      WHERE "forcedEndBy" = $1 AND "forcedEndReason" = 'active' AND "forcedEndAt" > NOW() - INTERVAL '24 hours'`,
    userId,
  );
  return rows[0]?.n ?? 0;
}

// May `userId` end this round without agreement, and on what grounds?
type ForceEndCheck = { ok: true; reason: "active" | "quiet" } | { ok: false; message: string };
async function rapidForceEndCheck(state: ActiveRapid, userId: string): Promise<ForceEndCheck> {
  const { match, roomId } = state;
  const opponent = userId === match.challengerId ? match.challengedId : match.challengerId;
  const turn = await rapidTurn(match, roomId);

  // They've stopped replying on their own turn. Not a cap matter: you're not
  // overruling someone, you're unsticking a round they walked away from.
  if (turn.turnOf === opponent && Date.now() - new Date(turn.lastAt).getTime() >= RAPID_QUIET_MS) {
    return { ok: true, reason: "quiet" };
  }
  if ((turn.counts[userId] ?? 0) < RAPID_MIN_MESSAGES || (turn.counts[opponent] ?? 0) < RAPID_MIN_MESSAGES) {
    return { ok: false, message: `You can end it once you've both made ${RAPID_MIN_MESSAGES} points — or if they stop replying for 2 minutes.` };
  }
  // Ending right after your own point would deny them the reply the format
  // promises — post a closing jab, then shut the door. On your turn, everything
  // you've said has been answered.
  if (turn.turnOf !== userId) {
    return { ok: false, message: "Let them answer your last point first." };
  }
  if ((await rapidForceEndsToday(userId)) >= RAPID_FORCE_END_DAILY) {
    return { ok: false, message: `You've used today's ${RAPID_FORCE_END_DAILY} early endings. Move on together, or Leave (which forfeits).` };
  }
  return { ok: true, reason: "active" };
}

interface ActiveRapid { match: any; roomId: string }

async function loadActiveRapid(roomName: string): Promise<ActiveRapid | null> {
  const matches = await prisma.$queryRawUnsafe<any[]>(
    `SELECT * FROM "CompetitiveMatch" WHERE "roomName"=$1 AND status='active' AND "isRapid"=TRUE LIMIT 1`,
    roomName,
  );
  if (!matches.length) return null;
  const room = await prisma.room.findUnique({ where: { name: roomName }, select: { id: true } });
  if (!room) return null;
  return { match: matches[0], roomId: room.id };
}

// The bar scores claims and only moves once both sides have spoken, so short of
// this there is nothing to read a result off either way.
async function rapidBelowFloor({ match, roomId }: ActiveRapid): Promise<boolean> {
  const counts = await prisma.$queryRawUnsafe<{ userId: string; n: bigint }[]>(
    `SELECT "userId", COUNT(*) AS n FROM "Message"
     WHERE "roomId"=$1 AND "userId" IS NOT NULL GROUP BY "userId"`,
    roomId,
  );
  const said = (id: string) => Number(counts.find((c) => c.userId === id)?.n ?? 0);
  return said(match.challengerId) < RAPID_MIN_MESSAGES || said(match.challengedId) < RAPID_MIN_MESSAGES;
}

// ─── Abandoned ranked matches ────────────────────────────────────────────────
// Battle Grounds completion is entirely client-driven, and nothing ever ended a
// match nobody came back to: resolveRapidMatchesFor filters isRapid, so a ranked
// 1v1 whose players closed the tab stayed 'active' forever with both ratings
// untouched. That made the optimal play when losing "walk away" — the exact
// reflex the void/forfeit rules elsewhere exist to break — and left zombie
// matches on /watch and the bar-tick table growing on rooms that never end.
//
// Deliberately NOT a disconnect forfeit like Rapid. Rapid rounds are short, with
// strangers, on a separate ladder; a ranked match carries real ELO and a phone
// losing signal for thirty seconds must not cost a rating. So this waits for a
// long silence and then resolves on the MERITS: too little to judge is voided,
// and anything else goes through the normal judge on the transcript that exists.
// Leaving therefore stops being free without becoming a trapdoor. Deliberate
// concession still has its own button.
const BG_ABANDON_SILENCE_MS = 15 * 60_000;   // generous: considered debate, not blitz
const BG_ABANDON_SWEEP_MS = 2 * 60_000;

async function sweepAbandonedBattleMatches(): Promise<void> {
  try {
    // Silence is measured from the last message, falling back to when the room
    // was created so a match nobody ever spoke in is still cleaned up.
    const stale = await prisma.$queryRawUnsafe<{ roomName: string; roomId: string }[]>(
      `SELECT cm."roomName", r.id AS "roomId"
         FROM "CompetitiveMatch" cm
         JOIN "Room" r ON r.name = cm."roomName"
        WHERE cm.status = 'active'
          AND cm."isRapid" IS NOT TRUE AND cm."tournamentId" IS NULL
          AND COALESCE(
                (SELECT MAX(m."createdAt") FROM "Message" m WHERE m."roomId" = r.id),
                r."createdAt"
              ) < NOW() - ($1::int * INTERVAL '1 millisecond')
        LIMIT 25`,
      BG_ABANDON_SILENCE_MS,
    );
    if (!stale.length) return;

    for (const { roomName, roomId } of stale) {
      const matches = await prisma.$queryRawUnsafe<any[]>(
        `SELECT * FROM "CompetitiveMatch" WHERE "roomName"=$1 AND status='active' LIMIT 1`, roomName);
      if (!matches.length) continue;

      if (await rapidBelowFloor({ match: matches[0], roomId })) {
        // Nothing to read a result off. Claim it first so a late settle can't
        // also fire, then void: no ELO either way.
        const claimed = await prisma.$executeRawUnsafe(
          `UPDATE "CompetitiveMatch" SET status='closing' WHERE "roomName"=$1 AND status='active'`, roomName);
        if (claimed !== 1) continue;
        await voidRapidRound(roomName, "This match was abandoned before there was enough to judge — no result, no rating change.");
        console.log("[abandon] voided", roomName);
        continue;
      }

      // Enough was argued to decide it. No forcedWinner — completeCompetitiveMatch
      // does its own single-flight on status='active', so it must NOT be pre-claimed.
      // A judge that can't decide leaves the match 'active' for the next pass.
      const done = await completeCompetitiveMatch(roomName).catch((e) => {
        if (!(e instanceof JudgeUnavailableError)) console.error("[abandon] judge", roomName, e);
        return null;
      });
      if (done) console.log("[abandon] judged", roomName);
    }
  } catch (e) { console.error("[sweepAbandonedBattleMatches]", e); }
}

// Every active rapid round this user is in. Match completion is otherwise
// entirely client-driven, so without this an abandoned round stays 'active'
// forever — and in a queue of strangers, walking out is routine.
async function resolveRapidMatchesFor(userId: string): Promise<void> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ roomName: string }[]>(
      `SELECT "roomName" FROM "CompetitiveMatch"
       WHERE status = 'active' AND "isRapid" = TRUE AND ($1 IN ("challengerId","challengedId"))`,
      userId,
    );
    for (const m of rows) await forfeitRapidRound(m.roomName, userId);
  } catch (e) { console.error("[resolveRapidMatchesFor]", e); }
}

// The categories, with how many claims are actually live in each.
//
// `count` used to be the length of the hardcoded seed list, which stopped being
// true the moment propositions became a table — it would have kept reporting 5
// per category however many were approved.
app.get("/api/topics", async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<{ categoryId: string; n: bigint }[]>(
      `SELECT "categoryId", COUNT(*) AS n FROM "Proposition" WHERE "status" = 'live' GROUP BY "categoryId"`,
    );
    const live = new Map(rows.map((r) => [r.categoryId, Number(r.n)]));
    res.json(TOPIC_CATALOG.map((c) => ({ id: c.id, label: c.label, count: live.get(c.id) ?? 0 })));
  } catch (e) {
    console.error("[GET /api/topics]", e);
    res.status(500).json({ error: "Failed to load categories" });
  }
});

// Browse the curated claim set. Distinct from GET /api/deck, which deliberately
// serves only claims you HAVEN'T answered — for picking a debate topic you want
// the whole live catalogue, including ones you already hold a position on
// (arguing a claim you've taken a side on is the point, not a conflict).
//
// Read-only over vetted public content, so it needs auth (the global /api wall)
// but no ownership check: every live proposition is visible to every player.
app.get("/api/propositions", heavyReadLimiter, async (req, res) => {
  try {
    const category = typeof req.query.category === "string" && isCategoryId(req.query.category)
      ? req.query.category : null;
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";

    const where: string[] = [`status = 'live'`];
    const args: unknown[] = [];
    if (category) { args.push(category); where.push(`"categoryId" = $${args.length}`); }
    if (q) { args.push(`%${q}%`); where.push(`text ILIKE $${args.length}`); }

    const rows = await prisma.$queryRawUnsafe<{ id: string; text: string; categoryId: string }[]>(
      `SELECT id, text, "categoryId" FROM "Proposition"
        WHERE ${where.join(" AND ")}
        ORDER BY "categoryId", text
        LIMIT 200`, ...args);

    res.json({ propositions: rows.map(r => ({ ...r, label: categoryLabel(r.categoryId) })) });
  } catch (e) {
    console.error("[GET /api/propositions]", e);
    res.status(500).json({ error: "Couldn't load the claim library." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// The deck
// ═══════════════════════════════════════════════════════════════════════════
// Users take sides on claims here, ahead of and outside any match. Rapid
// pairing reads the result, which is what lets it find someone who genuinely
// disagrees with you rather than dealing you a random side.
//
// It also carries the friction the match can't afford: stance and confidence
// are collected in advance, so queueing stays a single tap.

// Positions needed before Rapid will queue you. Two strangers can only be
// paired where their beliefs OVERLAP, so a user with a handful of positions
// mostly can't be matched at all — the gate is a matching requirement first
// and an onboarding step second.
const DECK_GATE = 10;

// Cards to take a side on, plus progress toward the gate.
app.get("/api/deck", async (req, res) => {
  try {
    const userId = actorId(req);
    if (!userId) return res.status(400).json({ error: "userId required" });
    const limit = Number(req.query.limit ?? 20);

    const [cards, positioned] = await Promise.all([
      getDeck(prisma, userId, limit),
      beliefCount(prisma, userId),
    ]);
    res.json({ cards, positioned, gate: DECK_GATE });
  } catch (e) {
    console.error("[GET /api/deck]", e);
    res.status(500).json({ error: "Failed to load deck" });
  }
});

// Take a side. `confidence` is 1 (held) or 2 (strongly held); skip sends neither.
app.post("/api/deck/position", async (req, res) => {
  try {
    const userId = actorId(req);
    const { propositionId, stance, confidence, roomName, correction } = req.body as {
      propositionId?: string; stance?: Stance; confidence?: number; roomName?: string; correction?: boolean;
    };
    if (!userId || !propositionId) return res.status(400).json({ error: "userId and propositionId required" });
    if (stance !== "agree" && stance !== "disagree" && stance !== "skip") {
      return res.status(400).json({ error: "stance must be agree, disagree or skip" });
    }
    if (stance !== "skip" && confidence !== 1 && confidence !== 2) {
      return res.status(400).json({ error: "confidence must be 1 or 2" });
    }

    // The room is attribution, not decoration: it is what the Open Minds and
    // Persuaders boards count, and what analytics credits a debate for. It
    // arrived straight from the request body, so anyone could stamp a position
    // with a room they were never in — inflating their own board, or someone
    // else's, from a script. Keep the position either way; drop the claim of
    // where it happened unless the caller was actually there.
    let attributedRoom: string | null = null;
    if (typeof roomName === "string" && roomName) {
      const room = await prisma.room.findUnique({
        where: { name: roomName }, select: { id: true, creatorId: true },
      }).catch(() => null);
      if (room && await restUserInRoom(userId, room)) attributedRoom = roomName;
    }

    const result = await recordBelief(
      prisma, userId, propositionId, stance,
      stance === "skip" ? null : confidence!,
      attributedRoom,
      !correction,
    );
    res.json({ ...result, positioned: await beliefCount(prisma, userId) });
  } catch (e) {
    console.error("[POST /api/deck/position]", e);
    res.status(500).json({ error: "Failed to record position" });
  }
});

// Resolve which claim a rapid round was about, and confirm the caller argued
// it. Shared by the aftermath GET and POST so the proposition is always taken
// from the ROUND, never from the client — you can only answer for the debate
// you were actually in, on the claim it was actually about.
type RoundResolution =
  | { kind: "ok"; propositionId: string }
  | { kind: "none" }                              // not a rapid round with a proposition
  | { kind: "error"; status: number; error: string };

async function resolveRapidRoundForUser(roomName: string, userId: string): Promise<RoundResolution> {
  // matchConfig is a raw-SQL column, NOT in the Prisma schema — every reader
  // goes through $queryRawUnsafe; prisma.room.findUnique({ select: {
  // matchConfig } }) throws a validation error.
  const roomRows = await prisma.$queryRawUnsafe<{ matchConfig: string | null }[]>(
    `SELECT "matchConfig" FROM "Room" WHERE name = $1 LIMIT 1`, roomName,
  );
  const matchConfig = roomRows[0]?.matchConfig ?? null;
  if (!matchConfig) return { kind: "error", status: 404, error: "No such round" };

  let cfg: any;
  try { cfg = JSON.parse(matchConfig); } catch { return { kind: "none" }; }
  // Gate on the PROPOSITION, not the mode. This used to require isRapid, which
  // meant the one question the product exists to ask — "did that move you?" —
  // was never asked in ranked play. Whether a debate changed a mind is the only
  // honest measure of whether this thing works, and the flagship mode wasn't
  // measuring it. A curated claim is all that's needed: it's the id that a
  // belief can be recorded against, which is also why this only fires for
  // library picks and not free-text challenges.
  if (!cfg?.propositionId) return { kind: "none" };
  if (userId !== cfg.challengerId && userId !== cfg.challengedId) {
    return { kind: "error", status: 403, error: "Not your round" };
  }
  return { kind: "ok", propositionId: cfg.propositionId };
}

async function aftermathAnswered(userId: string, roomName: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<{ one: number }[]>(
    `SELECT 1 AS one FROM "RapidAftermathAnswered" WHERE "userId"=$1 AND "roomName"=$2 LIMIT 1`,
    userId, roomName,
  );
  return rows.length > 0;
}

// What was argued in a round, and where the caller stood on it going in.
//
// This is what closes the loop: deck -> match -> "did that move you?" -> deck.
// Whether a debate changes anyone's mind is the only honest measure of whether
// this product does what it says, and it's a question no comment section can
// even ask.
app.get("/api/rapid/aftermath/:roomName", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const round = await resolveRapidRoundForUser(req.params.roomName, userId);
    if (round.kind === "error") return res.status(round.status).json({ error: round.error });
    if (round.kind === "none") return res.json({ proposition: null });

    // Already answered — don't re-prompt. This is what a remounted client sees
    // after it's submitted once, so the prompt doesn't come back.
    if (await aftermathAnswered(userId, req.params.roomName)) {
      return res.json({ proposition: null, answered: true });
    }

    const rows = await prisma.$queryRawUnsafe<{ id: string; text: string; stance: string; confidence: number | null }[]>(
      `SELECT p."id", p."text", b."stance", b."confidence"
       FROM "Proposition" p
       LEFT JOIN "UserBelief" b ON b."propositionId" = p."id" AND b."userId" = $1
       WHERE p."id" = $2 LIMIT 1`,
      userId, round.propositionId,
    );
    if (!rows.length) return res.json({ proposition: null });

    res.json({
      proposition: { id: rows[0].id, text: rows[0].text },
      before: rows[0].stance ? { stance: rows[0].stance, confidence: rows[0].confidence } : null,
    });
  } catch (e) {
    console.error("[GET /api/rapid/aftermath]", e);
    res.status(500).json({ error: "Failed to load round" });
  }
});

// Record where the caller now stands, once. The proposition is the round's, not
// the client's — so this can't be used to log a mind-change for a claim you
// never argued or a room you weren't in. Idempotent per (user, room): the marker
// is claimed inside the same transaction as the belief write, so a re-open, a
// double-tap, or a page reload can't produce a second BeliefChange for one
// debate. Returns { changed } authoritatively, so the client shows held vs
// changed from the truth rather than guessing.
app.post("/api/rapid/aftermath/:roomName", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const roomName = req.params.roomName;
    const { stance, confidence } = req.body as { stance?: Stance; confidence?: number };
    if (stance !== "agree" && stance !== "disagree") {
      return res.status(400).json({ error: "stance must be agree or disagree" });
    }
    if (confidence !== 1 && confidence !== 2) {
      return res.status(400).json({ error: "confidence must be 1 or 2" });
    }

    const round = await resolveRapidRoundForUser(roomName, userId);
    if (round.kind === "error") return res.status(round.status).json({ error: round.error });
    if (round.kind === "none") return res.status(404).json({ error: "No such round" });

    const result = await prisma.$transaction(async (tx) => {
      // The marker is the gate. ON CONFLICT DO NOTHING returns rowcount 0 when
      // this room was already answered, and the whole transaction — marker AND
      // belief write — rolls back together if anything below throws, so a
      // failed write leaves nothing claimed and the user can retry.
      const claimed = await tx.$executeRawUnsafe(
        `INSERT INTO "RapidAftermathAnswered" ("userId","roomName") VALUES ($1,$2)
         ON CONFLICT ("userId","roomName") DO NOTHING`,
        userId, roomName,
      );
      if (claimed === 0) return { alreadyAnswered: true, changed: false };
      const r = await recordBelief(tx as any, userId, round.propositionId, stance, confidence, roomName, true);
      return { alreadyAnswered: false, changed: r.changed };
    });

    res.json(result);
  } catch (e) {
    console.error("[POST /api/rapid/aftermath]", e);
    res.status(500).json({ error: "Failed to record" });
  }
});

// ── Belief Map (Grounds Pro) ─────────────────────────────────────────────────
// Where you stand, and how that has moved. Reads the two halves of the belief
// layer together: "UserBelief" is current state (a destructive upsert, so it
// only knows NOW), and "BeliefChange" is the append-only log of every move.
//
// Self-only by construction — every query is keyed on the caller's own id, so
// there is no id parameter to tamper with. Pro-gated on a FRESH userIsPro read.
//
// Three honest gaps in the history, worth knowing before reading the numbers:
// the FIRST position on a claim is never logged (recordBelief only writes a
// change when a previous stance existed), skips in and out are excluded, and
// deck "Back" corrections pass log=false. So `shifts` counts real recorded
// movement, not "every edit ever" — it undercounts rather than inventing.
app.get("/api/beliefs/map", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    if (!(await userIsPro(userId))) {
      return res.status(402).json({ error: "The Belief Map is a Grounds Pro feature.", code: "pro_only" });
    }

    // Every COUNT is cast ::int and every AVG ::float8 — Postgres hands back
    // bigint/numeric otherwise, and neither survives res.json.
    const [totals, byCategory, claims, timeline, aftermath] = await Promise.all([
      prisma.$queryRawUnsafe<{
        positions: number; skipped: number; categories: number;
        flips: number; shifts: number; firstPositionAt: Date | null;
      }[]>(`
        SELECT
          (SELECT COUNT(*)::int FROM "UserBelief" WHERE "userId" = $1 AND stance <> 'skip')            AS positions,
          (SELECT COUNT(*)::int FROM "UserBelief" WHERE "userId" = $1 AND stance =  'skip')            AS skipped,
          (SELECT COUNT(DISTINCT p."categoryId")::int
             FROM "UserBelief" b JOIN "Proposition" p ON p.id = b."propositionId"
            WHERE b."userId" = $1 AND b.stance <> 'skip')                                              AS categories,
          (SELECT COUNT(*)::int FROM "BeliefChange" WHERE "userId" = $1 AND "fromStance" <> "toStance") AS flips,
          (SELECT COUNT(*)::int FROM "BeliefChange" WHERE "userId" = $1)                                AS shifts,
          (SELECT MIN("createdAt") FROM "UserBelief" WHERE "userId" = $1)                               AS "firstPositionAt"
      `, userId),

      prisma.$queryRawUnsafe<{
        categoryId: string; positions: number; agrees: number;
        disagrees: number; strong: number; moved: number; lean: number | null;
      }[]>(`
        SELECT p."categoryId",
               COUNT(*)::int                                      AS positions,
               COUNT(*) FILTER (WHERE b.stance = 'agree')::int    AS agrees,
               COUNT(*) FILTER (WHERE b.stance = 'disagree')::int AS disagrees,
               COUNT(*) FILTER (WHERE b.confidence = 2)::int      AS strong,
               COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM "BeliefChange" c
                 WHERE c."userId" = b."userId" AND c."propositionId" = b."propositionId"))::int AS moved,
               ROUND(AVG(CASE b.stance WHEN 'agree'    THEN  b.confidence
                                       WHEN 'disagree' THEN -b.confidence END), 3)::float8      AS lean
        FROM "UserBelief" b
        JOIN "Proposition" p ON p.id = b."propositionId"
        WHERE b."userId" = $1 AND b.stance <> 'skip'
        GROUP BY p."categoryId"
        ORDER BY positions DESC, p."categoryId"
      `, userId),

      prisma.$queryRawUnsafe<{
        propositionId: string; text: string; categoryId: string; stance: string;
        confidence: number | null; axis: number | null; changes: number;
        createdAt: Date; updatedAt: Date;
      }[]>(`
        SELECT b."propositionId", p.text, p."categoryId", b.stance, b.confidence,
               (CASE b.stance WHEN 'agree'    THEN  b.confidence
                              WHEN 'disagree' THEN -b.confidence END)::int AS axis,
               (SELECT COUNT(*)::int FROM "BeliefChange" c
                 WHERE c."userId" = b."userId" AND c."propositionId" = b."propositionId") AS changes,
               b."createdAt", b."updatedAt"
        FROM "UserBelief" b
        JOIN "Proposition" p ON p.id = b."propositionId"
        WHERE b."userId" = $1 AND b.stance <> 'skip'
        ORDER BY b."updatedAt" DESC
        LIMIT 300
      `, userId),

      prisma.$queryRawUnsafe<{
        id: string; propositionId: string; text: string; categoryId: string;
        fromStance: string; toStance: string; fromConfidence: number | null;
        toConfidence: number | null; flipped: boolean; inDebate: boolean; createdAt: Date;
      }[]>(`
        SELECT c.id, c."propositionId", p.text, p."categoryId",
               c."fromStance", c."toStance", c."fromConfidence", c."toConfidence",
               (c."fromStance" <> c."toStance") AS flipped,
               (c."roomName" IS NOT NULL)       AS "inDebate",
               c."createdAt"
        FROM "BeliefChange" c
        JOIN "Proposition" p ON p.id = c."propositionId"
        WHERE c."userId" = $1
        ORDER BY c."createdAt" DESC
        LIMIT 100
      `, userId),

      // Held-your-ground vs moved, over the rounds where you were actually
      // ASKED. "Answered but no BeliefChange for that room" is the only record
      // that you debated and held — EXISTS rather than a join, because two
      // changes sharing a roomName would otherwise fan the count out.
      prisma.$queryRawUnsafe<{ answered: number; moved: number; flipped: number }[]>(`
        SELECT COUNT(*)::int AS answered,
               COUNT(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM "BeliefChange" c
                  WHERE c."userId" = a."userId" AND c."roomName" = a."roomName"))::int AS moved,
               COUNT(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM "BeliefChange" c
                  WHERE c."userId" = a."userId" AND c."roomName" = a."roomName"
                    AND c."fromStance" <> c."toStance"))::int AS flipped
        FROM "RapidAftermathAnswered" a
        WHERE a."userId" = $1
      `, userId),
    ]);

    const t = totals[0] ?? { positions: 0, skipped: 0, categories: 0, flips: 0, shifts: 0, firstPositionAt: null };
    const a = aftermath[0] ?? { answered: 0, moved: 0, flipped: 0 };

    res.json({
      totals: { ...t, gate: DECK_GATE },
      aftermath: { ...a, held: a.answered - a.moved },
      byCategory: byCategory.map((c) => ({ ...c, label: categoryLabel(c.categoryId), lean: c.lean ?? 0 })),
      claims: claims.map((c) => ({ ...c, label: categoryLabel(c.categoryId) })),
      timeline: timeline.map((c) => ({ ...c, label: categoryLabel(c.categoryId) })),
    });
  } catch (e) {
    console.error("[GET /api/beliefs/map]", e);
    res.status(500).json({ error: "Couldn't load your belief map." });
  }
});

// ── Review ───────────────────────────────────────────────────────────────────
// Generated claims land as drafts; nothing reaches the deck without a human.

async function isAdmin(userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const rows = await prisma.$queryRawUnsafe<{ isAdmin: boolean }[]>(
    `SELECT "isAdmin" FROM "User" WHERE id = $1`, userId,
  );
  return !!rows[0]?.isAdmin;
}

app.get("/api/admin/propositions", async (req, res) => {
  try {
    const userId = actorId(req);
    if (!(await isAdmin(userId))) return res.status(403).json({ error: "Admins only" });
    const status = (req.query.status as string) ?? "draft";
    // The agree/disagree split is the only real measure of whether a claim
    // belongs in the deck, and it's one nothing can know in advance — a
    // generator can't tell that "politicians shouldn't trade stocks" polls at
    // 90%. A claim nobody argues with is dead weight: it can't produce a
    // pairing, and every deck slot it occupies is one a live claim didn't get.
    // Surfacing the split here is what lets the deck curate itself.
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT p."id", p."text", p."categoryId", p."status", p."source", p."createdAt",
              COALESCE(t.n, 0)::int      AS "positions",
              COALESCE(t.agrees, 0)::int AS "agrees"
       FROM "Proposition" p
       LEFT JOIN (
         SELECT "propositionId",
                COUNT(*)                                      AS n,
                COUNT(*) FILTER (WHERE stance = 'agree')      AS agrees
         FROM "UserBelief" WHERE stance <> 'skip' GROUP BY "propositionId"
       ) t ON t."propositionId" = p."id"
       WHERE p."status" = $1
       ORDER BY p."categoryId", p."createdAt" DESC LIMIT 500`,
      status,
    );
    res.json(rows);
  } catch (e) {
    console.error("[GET /api/admin/propositions]", e);
    res.status(500).json({ error: "Failed to load propositions" });
  }
});

app.post("/api/admin/propositions/:id", async (req, res) => {
  try {
    const userId = actorId(req);
    if (!(await isAdmin(userId))) return res.status(403).json({ error: "Admins only" });
    const { status } = req.body as { status?: string };
    if (status !== "live" && status !== "draft" && status !== "retired") {
      return res.status(400).json({ error: "status must be live, draft or retired" });
    }
    await prisma.$executeRawUnsafe(
      `UPDATE "Proposition" SET "status" = $1 WHERE "id" = $2`, status, req.params.id,
    );
    res.json({ ok: true });
  } catch (e) {
    console.error("[POST /api/admin/propositions/:id]", e);
    res.status(500).json({ error: "Failed to update proposition" });
  }
});

app.get("/api/rapid/queue-size", async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`SELECT COUNT(*) AS count FROM "DebateQueue"`);
    res.json({ waiting: Number(rows[0]?.count ?? 0) });
  } catch { res.json({ waiting: 0 }); }
});

app.get("/api/rapid/leaderboard", async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT u.id, u.username, u."rapidElo" AS elo,
              COALESCE(w.count, 0)::int AS wins,
              COALESCE(l.count, 0)::int AS losses
       FROM "User" u
       JOIN (SELECT DISTINCT "challengerId" AS uid FROM "CompetitiveMatch" WHERE "isRapid" = TRUE AND status='complete'
             UNION SELECT DISTINCT "challengedId" FROM "CompetitiveMatch" WHERE "isRapid" = TRUE AND status='complete') p ON p.uid = u.id
       LEFT JOIN (SELECT "winnerId" AS uid, COUNT(*)::int AS count FROM "CompetitiveMatch"
                  WHERE "isRapid" = TRUE AND status='complete' GROUP BY "winnerId") w ON w.uid = u.id
       LEFT JOIN (SELECT uid, COUNT(*)::int AS count FROM (
                    SELECT "challengerId" AS uid, "winnerId" FROM "CompetitiveMatch" WHERE "isRapid" = TRUE AND status='complete'
                    UNION ALL
                    SELECT "challengedId" AS uid, "winnerId" FROM "CompetitiveMatch" WHERE "isRapid" = TRUE AND status='complete'
                  ) x WHERE "winnerId" IS DISTINCT FROM uid GROUP BY uid) l ON l.uid = u.id
       WHERE u."deletedAt" IS NULL AND NOT u."isBot"
       ORDER BY u."rapidElo" DESC LIMIT 25`,
    ).catch(() => [] as any[]);
    res.json(rows.map((r) => ({ ...r, wins: Number(r.wins), losses: Number(r.losses), elo: Number(r.elo) })));
  } catch (e) { console.error("[rapid leaderboard]", e); res.status(500).json({ error: "Server error" }); }
});

// Your standing in Rapid, and only that. The full profile payload carries
// rapidElo and rapidRank, but it also computes credibility, medals and half a
// dozen counts — far too heavy for a header that just needs a rating and a
// record. Self only: it reads the caller, never a path param.
// How many times today the caller can still end a round on an opponent who is
// still arguing, and how long a silence counts as "gone quiet". The room uses
// it to label and time the "End now" control; the socket handler re-checks.
app.get("/api/rapid/force-ends", async (req, res) => {
  try {
    const used = await rapidForceEndsToday(actorId(req)!);
    res.json({ remaining: Math.max(0, RAPID_FORCE_END_DAILY - used), limit: RAPID_FORCE_END_DAILY, quietMs: RAPID_QUIET_MS, minMessages: RAPID_MIN_MESSAGES });
  } catch (e) {
    console.error("[GET /api/rapid/force-ends]", e);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/rapid/me", async (req, res) => {
  const uid = actorId(req);
  if (!uid) return res.status(401).json({ error: "Sign in required" });
  try {
    const [eloRows, recordRows, rankRows] = await Promise.all([
      prisma.$queryRawUnsafe<any[]>(`SELECT "rapidElo"::int AS elo FROM "User" WHERE id = $1`, uid),
      // Only 'complete' counts. A voided round leaves no result and no rating
      // change, so counting it as a loss would punish the abandoned player.
      prisma.$queryRawUnsafe<any[]>(
        `SELECT COUNT(*) FILTER (WHERE "winnerId" = $1)::int AS wins,
                COUNT(*) FILTER (WHERE "winnerId" IS NOT NULL AND "winnerId" <> $1)::int AS losses
         FROM "CompetitiveMatch"
         WHERE status = 'complete' AND "isRapid" = TRUE
           AND ("challengerId" = $1 OR "challengedId" = $1)`, uid),
      // Same cohort as the leaderboard: anyone who has finished a rapid round.
      prisma.$queryRawUnsafe<any[]>(
        `WITH cohort AS (
           SELECT u.id, u."rapidElo" AS elo FROM "User" u
           WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND EXISTS (
             SELECT 1 FROM "CompetitiveMatch" cm
              WHERE cm.status = 'complete' AND cm."isRapid" = TRUE
                AND (cm."challengerId" = u.id OR cm."challengedId" = u.id))
         ),
         r AS (SELECT id, RANK() OVER (ORDER BY elo DESC) AS rank, COUNT(*) OVER () AS total FROM cohort)
         SELECT rank::int AS rank, total::int AS total FROM r WHERE id = $1`, uid),
    ]);
    res.json({
      elo: Number(eloRows[0]?.elo ?? 1200),
      wins: Number(recordRows[0]?.wins ?? 0),
      losses: Number(recordRows[0]?.losses ?? 0),
      // null until you've finished a round — an unplayed player has no rank,
      // which is different from being last.
      rank: rankRows[0]?.rank != null ? Number(rankRows[0].rank) : null,
      total: rankRows[0]?.total != null ? Number(rankRows[0].total) : null,
    });
  } catch (e) { console.error("[GET /api/rapid/me]", e); res.status(500).json({ error: "Server error" }); }
});

// ─── Team competitive matches (pre-formed teams, 1v1–3v3) ─────────────────────

const OPP_STANCE = (s: string) => (s === "affirmative" ? "negative" : "affirmative");

// Count accepted + invited members on a side
async function teamCounts(challengeId: string): Promise<{ A: { accepted: number; total: number }; B: { accepted: number; total: number } }> {
  const rows = await prisma.$queryRawUnsafe<{ side: string; status: string; n: number }[]>(
    `SELECT side, status, COUNT(*)::int AS n FROM "ChallengeMember" WHERE "challengeId" = $1 GROUP BY side, status`,
    challengeId,
  );
  const out = { A: { accepted: 0, total: 0 }, B: { accepted: 0, total: 0 } };
  for (const r of rows) {
    const side = r.side === "A" ? out.A : out.B;
    side.total += Number(r.n);
    if (r.status === "accepted") side.accepted += Number(r.n);
  }
  return out;
}

// When both sides have `teamSize` accepted members, create the room + TeamMatch and notify.
async function startTeamMatchIfReady(challengeId: string): Promise<string | null> {
  const chRows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT * FROM "Challenge" WHERE id = $1 LIMIT 1`, challengeId,
  );
  if (chRows.length === 0) return null;
  const ch = chRows[0];
  if (ch.status === "matched") return null;
  const size = Number(ch.teamSize ?? 1);

  const members = await prisma.$queryRawUnsafe<any[]>(
    `SELECT * FROM "ChallengeMember" WHERE "challengeId" = $1 AND status = 'accepted' ORDER BY "createdAt" ASC`,
    challengeId,
  );
  // Exactly `size` a side, in join order — never more if a race let an extra
  // member in.
  const teamA = members.filter((m) => m.side === "A").map((m) => m.userId).slice(0, size);
  const teamB = members.filter((m) => m.side === "B").map((m) => m.userId).slice(0, size);
  if (teamA.length < size || teamB.length < size) return null;

  // Claim the start once. The 'matched' check above was a read, and the match
  // was only marked matched after it had been built, so two members accepting
  // at the same moment each built a TeamMatch for the same challenge.
  const claimed = await prisma.$executeRawUnsafe(
    `UPDATE "Challenge" SET status = 'matched' WHERE id = $1 AND status <> 'matched'`, challengeId,
  );
  if (claimed !== 1) return null;

  // Build room
  const shortId = Date.now().toString(36).slice(-5);
  const roomName = `comp-t${challengeId.slice(-5)}-${shortId}`;
  const wc = parseWinCondition(ch.winCondition);
  const sideAStance = ch.stance as string;
  const matchConfig = JSON.stringify({
    isCompetitive: true,
    isTeam: true,
    challengeId,
    topic: ch.claim,
    teamSize: size,
    sideAStance,
    sideBStance: OPP_STANCE(sideAStance),
    teamA,
    teamB,
    ...wc,
  });

  const captainA = members.find((m) => m.side === "A" && m.role === "captain")?.userId ?? teamA[0];
  const room = await prisma.room.create({ data: { name: roomName, isPrivate: false, creatorId: captainA } } as any);
  await prisma.$executeRawUnsafe(`UPDATE "Room" SET "matchConfig" = $1 WHERE "id" = $2`, matchConfig, room.id);
  await prisma.roomMember.createMany({
    data: [...teamA, ...teamB].map((uid) => ({ userId: uid, roomId: room.id })),
    skipDuplicates: true,
  } as any);

  // Snapshot each member's TEAM rating. Team play is its own ladder: a shared
  // result used to move each member's Battle Grounds (1v1) rating.
  const allIds = [...teamA, ...teamB];
  const eloRows = await prisma.$queryRawUnsafe<{ id: string; elo: number }[]>(
    `SELECT id, "teamElo" AS elo FROM "User" WHERE id = ANY($1::text[])`, allIds,
  );
  const eloBefore: Record<string, number> = {};
  for (const uid of allIds) eloBefore[uid] = Number(eloRows.find((r) => r.id === uid)?.elo ?? 1200);

  await prisma.$executeRawUnsafe(
    `INSERT INTO "TeamMatch"
       ("id","challengeId","roomName","topic","teamSize","sideAStance","teamA","teamB","eloBefore","ladder")
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,$8,'team')`,
    challengeId, roomName, ch.claim, size, sideAStance,
    JSON.stringify(teamA), JSON.stringify(teamB), JSON.stringify(eloBefore),
  );

  // Open the proposition bar for this match
  try {
    await createProposition({ roomName, matchType: "team", sideA: teamA, sideB: teamB, labelA: `Side A · ${sideAStance}`, labelB: `Side B · ${OPP_STANCE(sideAStance)}` });
  } catch (e) { console.error("[proposition team]", e); }

  // Notify all members their match is ready
  for (const uid of allIds) {
    const sids = userSockets.get(uid);
    if (!sids) continue;
    for (const sid of sids) io.to(sid).emit("teamMatchStarted", { roomName, topic: ch.claim });
  }
  return roomName;
}

// POST /api/team/challenges — create a pre-formed team challenge (captain of side A)
app.post("/api/team/challenges", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { topic, stance, teamSize, winCondition } = req.body as {
    topic: string; stance: "affirmative" | "negative"; teamSize: number; winCondition: object;
    };
    if (!userId || !topic?.trim() || !stance || !winCondition) {
      return res.status(400).json({ error: "userId, topic, stance, and winCondition required" });
    }
    const elig = await battleEligibility(userId);
    if (!elig.eligible) {
      return res.status(403).json({ error: "Finish your Battle Grounds entry requirements first.", reason: "locked", eligibility: elig });
    }
    const size = Math.min(3, Math.max(1, Number(teamSize) || 1));
    // Solo team (size 1) is immediately open; larger teams start in 'forming' while the captain invites
    const status = size === 1 ? "open" : "forming";
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO "Challenge" ("id","userId","claim","stance","winCondition","teamSize","status")
       VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6) RETURNING "id"`,
      userId, topic.trim(), stance, JSON.stringify(winCondition), size, status,
    );
    const challengeId = rows[0].id;
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ChallengeMember" ("id","challengeId","userId","side","role","status")
       VALUES (gen_random_uuid()::text,$1,$2,'A','captain','accepted')`,
      challengeId, userId,
    );
    res.json({ id: challengeId, status });
  } catch (e) {
    console.error("[team create]", e);
    res.status(500).json({ error: "Failed to create team challenge" });
  }
});

// POST /api/team/challenges/:id/invite — captain invites a user to their side
app.post("/api/team/challenges/:id/invite", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { targetUsername } = req.body as {targetUsername: string };
    const { id: challengeId } = req.params;
    if (!userId || !targetUsername?.trim()) return res.status(400).json({ error: "userId and targetUsername required" });

    const chRows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "Challenge" WHERE id = $1 LIMIT 1`, challengeId);
    if (chRows.length === 0) return res.status(404).json({ error: "Challenge not found" });
    const ch = chRows[0];
    const size = Number(ch.teamSize ?? 1);

    const meRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "ChallengeMember" WHERE "challengeId" = $1 AND "userId" = $2 AND role = 'captain' LIMIT 1`,
      challengeId, userId,
    );
    if (meRows.length === 0) return res.status(403).json({ error: "Only the team captain can invite" });
    const side = meRows[0].side as string;

    const counts = await teamCounts(challengeId);
    const sideCount = side === "A" ? counts.A.total : counts.B.total;
    if (sideCount >= size) return res.status(400).json({ error: "Your team is already full" });

    const target = await prisma.user.findFirst({
      where: { username: { equals: targetUsername.trim(), mode: "insensitive" } },
      select: { id: true, username: true },
    });
    if (!target) return res.status(404).json({ error: "User not found" });
    if (target.id === userId) return res.status(400).json({ error: "You're already on the team" });

    const dupe = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM "ChallengeMember" WHERE "challengeId" = $1 AND "userId" = $2 LIMIT 1`, challengeId, target.id,
    );
    if (dupe.length > 0) return res.status(400).json({ error: "That user is already invited or on a team" });

    await prisma.$executeRawUnsafe(
      `INSERT INTO "ChallengeMember" ("id","challengeId","userId","side","role","status")
       VALUES (gen_random_uuid()::text,$1,$2,$3,'member','invited')`,
      challengeId, target.id, side,
    );

    const captain = await prisma.user.findUnique({ where: { id: userId }, select: { username: true } });
    try {
      const notif = await (prisma as any).notification.create({
        data: {
          userId: target.id, type: "team_invite", fromUserId: userId,
          fromUsername: captain?.username ?? "A captain",
          content: ch.claim, roomName: challengeId,
        },
      });
      deliverNotification(target.id, notif);
    } catch { /* notification best-effort */ }

    res.json({ ok: true, invited: target.username });
  } catch (e) {
    console.error("[team invite]", e);
    res.status(500).json({ error: "Failed to send invite" });
  }
});

// POST /api/team/challenges/:id/respond — invitee accepts or declines
app.post("/api/team/challenges/:id/respond", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { accepted } = req.body as {accepted: boolean };
    const { id: challengeId } = req.params;
    if (!userId) return res.status(400).json({ error: "userId required" });

    const memRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "ChallengeMember" WHERE "challengeId" = $1 AND "userId" = $2 AND status = 'invited' LIMIT 1`,
      challengeId, userId,
    );
    if (memRows.length === 0) return res.status(404).json({ error: "No pending invite" });

    if (!accepted) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "ChallengeMember" WHERE "challengeId" = $1 AND "userId" = $2 AND status = 'invited'`,
        challengeId, userId,
      );
      return res.json({ ok: true, declined: true });
    }

    await prisma.$executeRawUnsafe(
      `UPDATE "ChallengeMember" SET status = 'accepted' WHERE "challengeId" = $1 AND "userId" = $2`,
      challengeId, userId,
    );

    // Advance challenge status as sides fill
    const chRows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "Challenge" WHERE id = $1 LIMIT 1`, challengeId);
    const ch = chRows[0];
    const size = Number(ch?.teamSize ?? 1);
    const counts = await teamCounts(challengeId);
    if (ch?.status === "forming" && counts.A.accepted >= size) {
      await prisma.$executeRawUnsafe(`UPDATE "Challenge" SET status = 'open' WHERE id = $1`, challengeId);
    }
    const roomName = await startTeamMatchIfReady(challengeId);
    res.json({ ok: true, roomName });
  } catch (e) {
    console.error("[team respond]", e);
    res.status(500).json({ error: "Failed to respond" });
  }
});

// POST /api/team/challenges/:id/accept — an opposing captain accepts an open team challenge
app.post("/api/team/challenges/:id/accept", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { id: challengeId } = req.params;
    if (!userId) return res.status(400).json({ error: "userId required" });

    const elig = await battleEligibility(userId);
    if (!elig.eligible) {
      return res.status(403).json({ error: "Finish your Battle Grounds entry requirements first.", reason: "locked", eligibility: elig });
    }

    // A team challenge: one with a side-A roster. Team-accepting a 1v1
    // challenge set it to 'filling' with nobody on side A — the match could
    // never start, it left the board, and its poster couldn't cancel it (1v1
    // cancel needs 'open').
    const chRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "Challenge" c WHERE c.id = $1 AND c.status = 'open'
         AND EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = c.id AND m.side = 'A')
       LIMIT 1`, challengeId,
    );
    if (chRows.length === 0) return res.status(404).json({ error: "Challenge not available" });
    const ch = chRows[0];
    const size = Number(ch.teamSize ?? 1);

    const already = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM "ChallengeMember" WHERE "challengeId" = $1 AND "userId" = $2 LIMIT 1`, challengeId, userId,
    );
    if (already.length > 0) return res.status(400).json({ error: "You're already in this match" });

    // Claim the opposing captaincy once. Read-then-write let two people accept
    // together and both become side B's captain — a 2-v-1 "1-v-1".
    const took = await prisma.$executeRawUnsafe(`UPDATE "Challenge" SET status = 'filling' WHERE id = $1 AND status = 'open'`, challengeId);
    if (took !== 1) return res.status(409).json({ error: "Challenge not available" });
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ChallengeMember" ("id","challengeId","userId","side","role","status")
       VALUES (gen_random_uuid()::text,$1,$2,'B','captain','accepted')`,
      challengeId, userId,
    );

    const roomName = await startTeamMatchIfReady(challengeId); // instant for 1v1
    res.json({ ok: true, status: "filling", roomName });
  } catch (e) {
    console.error("[team accept]", e);
    res.status(500).json({ error: "Failed to accept" });
  }
});

// DELETE /api/team/challenges/:id — captain A cancels a challenge that hasn't matched
app.delete("/api/team/challenges/:id", async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { id: challengeId } = req.params;
    await prisma.$executeRawUnsafe(
      `UPDATE "Challenge" SET status = 'cancelled'
       WHERE id = $1 AND "userId" = $2 AND status IN ('forming','open','filling')`,
      challengeId, userId,
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to cancel" });
  }
});

// GET /api/team/challenges — open team challenges looking for an opponent (exclude mine)
app.get("/api/team/challenges", async (req, res) => {
  try {
    const excludeUserId = actorId(req);
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT c.id, c.claim, c.stance, c."winCondition", c."teamSize", c."createdAt",
              u.id AS "captainId", u.username AS "captainName", u.elo AS "captainElo"
       FROM "Challenge" c JOIN "User" u ON c."userId" = u.id
       WHERE c.status = 'open'
         AND EXISTS (SELECT 1 FROM "ChallengeMember" m WHERE m."challengeId" = c.id)
         ${excludeUserId ? `AND NOT EXISTS (SELECT 1 FROM "ChallengeMember" m2 WHERE m2."challengeId" = c.id AND m2."userId" = $1)` : ``}
       ORDER BY c."createdAt" DESC LIMIT 50`,
      ...(excludeUserId ? [excludeUserId] : []),
    );
    res.json(rows);
  } catch (e) {
    console.error("[team challenges GET]", e);
    res.status(500).json({ error: "Failed to fetch team challenges" });
  }
});

// GET /api/team/invites?userId= — pending team invites for a user
app.get("/api/team/invites", async (req, res) => {
  try {
    const userId = actorId(req)!;
    if (!userId) return res.status(400).json({ error: "userId required" });
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT m.id AS "memberId", m.side, m."challengeId", c.claim, c.stance, c."teamSize",
              cap.username AS "captainName", cap.elo AS "captainElo"
       FROM "ChallengeMember" m
       JOIN "Challenge" c ON m."challengeId" = c.id
       JOIN "User" cap ON c."userId" = cap.id
       WHERE m."userId" = $1 AND m.status = 'invited' AND c.status IN ('forming','open','filling')
       ORDER BY m."createdAt" DESC`,
      userId,
    );
    res.json(rows);
  } catch (e) {
    console.error("[team invites GET]", e);
    res.status(500).json({ error: "Failed to fetch invites" });
  }
});

// GET /api/team/mine?userId= — challenges the user is part of (any side/role)
app.get("/api/team/mine", async (req, res) => {
  try {
    const userId = actorId(req)!;
    if (!userId) return res.status(400).json({ error: "userId required" });
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT c.id, c.claim, c.stance, c."winCondition", c."teamSize", c.status, c."createdAt",
              m.side AS "mySide", m.role AS "myRole",
              t."roomName"
       FROM "ChallengeMember" m
       JOIN "Challenge" c ON m."challengeId" = c.id
       LEFT JOIN "TeamMatch" t ON t."challengeId" = c.id
       WHERE m."userId" = $1 AND m.status = 'accepted' AND c.status != 'cancelled'
       ORDER BY c."createdAt" DESC LIMIT 50`,
      userId,
    );
    res.json(rows);
  } catch (e) {
    console.error("[team mine GET]", e);
    res.status(500).json({ error: "Failed to fetch your team matches" });
  }
});

// GET /api/team/challenges/:id — full roster for the lobby view
app.get("/api/team/challenges/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const chRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT c.*, u.username AS "captainName" FROM "Challenge" c JOIN "User" u ON c."userId" = u.id WHERE c.id = $1 LIMIT 1`, id,
    );
    if (chRows.length === 0) return res.status(404).json({ error: "Not found" });
    const members = await prisma.$queryRawUnsafe<any[]>(
      `SELECT m.side, m.role, m.status, u.id AS "userId", u.username, u.elo
       FROM "ChallengeMember" m JOIN "User" u ON m."userId" = u.id
       WHERE m."challengeId" = $1 ORDER BY m."createdAt" ASC`, id,
    );
    const ch = chRows[0];
    let wc: any = null;
    try { wc = JSON.parse(ch.winCondition); } catch { /* ignore */ }
    res.json({
      id: ch.id, topic: ch.claim, stance: ch.stance, teamSize: Number(ch.teamSize ?? 1),
      status: ch.status, winCondition: wc, captainName: ch.captainName,
      sideA: members.filter((m) => m.side === "A"),
      sideB: members.filter((m) => m.side === "B"),
    });
  } catch (e) {
    console.error("[team roster GET]", e);
    res.status(500).json({ error: "Failed to fetch roster" });
  }
});

// POST /api/team/complete — team-aware AI judge + ELO (idempotent)
app.post("/api/team/complete", aiRouteLimiter, async (req, res) => {
  try {
    const { roomName, forfeitUserId } = req.body as { roomName: string; forfeitUserId?: string };
    if (!roomName) return res.status(400).json({ error: "roomName required" });

    const matchRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "TeamMatch" WHERE "roomName" = $1 LIMIT 1`, roomName,
    );
    if (matchRows.length === 0) return res.status(404).json({ error: "Team match not found" });
    const match = matchRows[0];

    const teamA: string[] = JSON.parse(match.teamA);
    const teamB: string[] = JSON.parse(match.teamB);
    const eloBefore: Record<string, number> = JSON.parse(match.eloBefore ?? "{}");

    // Same rule as the 1v1: only the people in the match may end it. teamA and
    // teamB are the accepted ChallengeMember roster frozen onto the TeamMatch
    // row when it started, so they are the participant list — a spectator's
    // client never posts here, and a stranger's has no business to.
    const caller = actorId(req)!;
    const callerSide = teamA.includes(caller) ? "A" : teamB.includes(caller) ? "B" : null;
    if (!callerSide) {
      return res.status(403).json({ error: "Only a debater in this match can complete it" });
    }

    // You may only forfeit your OWN side. Naming anyone on the other team would
    // be handing yourself the match, so the id has to sit on the caller's side —
    // which permits the client's own "I forfeit" and nothing else.
    if (forfeitUserId !== undefined) {
      const forfeitSide = teamA.includes(forfeitUserId) ? "A" : teamB.includes(forfeitUserId) ? "B" : null;
      if (forfeitSide !== callerSide) {
        return res.status(403).json({ error: "You can only forfeit your own side" });
      }
    }

    // Idempotent
    if (match.status === "complete") {
      const eloAfter: Record<string, number> = JSON.parse(match.eloAfter ?? "{}");
      return res.json({ isTeam: true, winningSide: match.winningSide, verdict: match.verdict, teamA, teamB, eloBefore, eloAfter, sideAStance: match.sideAStance, topic: match.topic });
    }

    // Single-flight (see /api/competitive/complete): every member of both teams
    // posts /complete at match end, so without this each would run the judge and
    // write ELO. One atomic claim; the rest wait for and return the stored result.
    const claimed = await prisma.$executeRawUnsafe(
      `UPDATE "TeamMatch" SET status='judging' WHERE "roomName"=$1 AND status='active'`, roomName,
    );
    if (claimed !== 1) {
      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const done = await prisma.$queryRawUnsafe<any[]>(
          `SELECT * FROM "TeamMatch" WHERE "roomName"=$1 AND status='complete' LIMIT 1`, roomName,
        );
        if (done.length) {
          const m = done[0];
          return res.json({ isTeam: true, winningSide: m.winningSide, verdict: m.verdict, teamA, teamB, eloBefore, eloAfter: JSON.parse(m.eloAfter ?? "{}"), sideAStance: m.sideAStance, topic: m.topic });
        }
      }
      return res.status(409).json({ error: "Match is being completed" });
    }

    const roomRow = await prisma.room.findUnique({ where: { name: roomName }, select: { id: true } });
    if (!roomRow) return res.status(404).json({ error: "Room not found" });

    const messages = await prisma.message.findMany({
      where: { roomId: roomRow.id },
      include: { user: { select: { id: true, username: true } } },
      orderBy: { createdAt: "asc" },
      take: 60,
    });
    const sideOf = (uid: string) => (teamA.includes(uid) ? "A" : teamB.includes(uid) ? "B" : "?");
    const transcript = messages
      .map((m) => `[Team ${sideOf(m.userId ?? "")}] ${m.user?.username ?? "User"}: ${transcriptText(m.content)}`)
      .join("\n");

    let winningSide: "A" | "B" = "A";
    let verdict = "The debate was inconclusive.";
    let decided = false;

    if (forfeitUserId) {
      decided = true;
      // Forfeiting side loses
      winningSide = teamA.includes(forfeitUserId) ? "B" : "A";
      verdict = "A team forfeited the match.";
    } else {
      try {
        const Anthropic = (await import("@anthropic-ai/sdk")).default;
        const anthropic = new Anthropic();
        const judgePrompt =
          `You are an impartial debate judge for a team debate on the proposition: "${match.topic}". ` +
          `Team A argued ${match.sideAStance}; Team B argued ${OPP_STANCE(match.sideAStance)}. ` +
          `Based on logic, evidence quality, and persuasion across all members, decide which team argued better. ` +
          `Return ONLY valid JSON: {"winningSide":"A" or "B","verdict":"one concise sentence"}\n\nTranscript:\n${transcript}`;
        const response = await anthropic.messages.create({
          model: "claude-haiku-4-5", max_tokens: 150,
          messages: [{ role: "user", content: judgePrompt }],
        });
        const raw = response.content[0].type === "text" ? response.content[0].text.trim() : "";
        const parsed = JSON.parse(firstJsonObject(raw) ?? raw);
        const side = String(parsed.winningSide ?? "").trim().toUpperCase();
        if (side === "A" || side === "B") { winningSide = side; decided = true; }
        if (decided && typeof parsed.verdict === "string" && parsed.verdict) verdict = parsed.verdict;
      } catch (e) {
        console.error("[team judge]", e);
      }

      // The judge failing used to hand Team A the match ("A" is the default
      // above), ratings included. The teams' scored claims decide instead; if
      // there are none on one side, nothing is settled and the match reopens.
      if (!decided) {
        const rows = await prisma.$queryRawUnsafe<{ side: string; avg: number }[]>(
          `SELECT CASE WHEN "claimantId" = ANY($2::text[]) THEN 'A' ELSE 'B' END AS side, AVG(score)::float8 AS avg
             FROM "Claim"
            WHERE "roomId" = $1 AND score IS NOT NULL AND "claimantId" = ANY($3::text[])
            GROUP BY 1`,
          roomRow.id, teamA, [...teamA, ...teamB],
        ).catch(() => [] as any[]);
        const a = rows.find((r) => r.side === "A")?.avg, b = rows.find((r) => r.side === "B")?.avg;
        if (a == null || b == null || Math.round(a * 10) === Math.round(b * 10)) {
          await prisma.$executeRawUnsafe(`UPDATE "TeamMatch" SET status='active' WHERE "roomName"=$1 AND status='judging'`, roomName);
          return res.status(503).json({ error: "The judge couldn't reach a decision — try again in a moment.", code: "judge_unavailable" });
        }
        winningSide = a > b ? "A" : "B";
        verdict = `Decided on the scored claims: Team A ${Math.round(a)}/100 against Team B ${Math.round(b)}/100.`;
      }
    }

    // ELO: each member rated against the opposing team's average
    const avg = (ids: string[]) => ids.reduce((s, id) => s + (eloBefore[id] ?? 1200), 0) / Math.max(1, ids.length);
    const avgA = avg(teamA);
    const avgB = avg(teamB);
    const eloAfter: Record<string, number> = {};
    for (const uid of teamA) {
      const { newA } = calcElo(eloBefore[uid] ?? 1200, avgB, winningSide === "A");
      eloAfter[uid] = newA;
    }
    for (const uid of teamB) {
      const { newA } = calcElo(eloBefore[uid] ?? 1200, avgA, winningSide === "B");
      eloAfter[uid] = newA;
    }
    // The change, not the after-value: see completeCompetitiveMatch. On the
    // ladder the match was started on — the team rating, or for a match begun
    // before team play had its own ladder, the Battle Grounds rating its
    // snapshot was taken from. Column chosen from a fixed pair, safe to inline.
    const ladderCol = match.ladder === "team" ? `"teamElo"` : `elo`;
    for (const uid of [...teamA, ...teamB]) {
      await prisma.$executeRawUnsafe(`UPDATE "User" SET ${ladderCol} = ${ladderCol} + $1 WHERE id = $2`, eloAfter[uid] - (eloBefore[uid] ?? 1200), uid);
    }

    await prisma.$executeRawUnsafe(
      `UPDATE "TeamMatch" SET status='complete', "winningSide"=$1, verdict=$2, "eloAfter"=$3, "completedAt"=NOW()
       WHERE "roomName"=$4`,
      winningSide, verdict, JSON.stringify(eloAfter), roomName,
    );

    const payload = { isTeam: true, winningSide, verdict, teamA, teamB, eloBefore, eloAfter, sideAStance: match.sideAStance, topic: match.topic };
    // Broadcast to everyone in the room (spectators + all players) for live verdicts
    io.to(roomName).emit("matchComplete", payload);

    // Freeze the proposition bar at its final value
    settleProposition(roomName).catch(() => {});

    // Debating counts toward the daily streak, not just chatting.
    for (const uid of [...teamA, ...teamB]) bumpDailyStreak(uid).catch(() => {});

    res.json(payload);
  } catch (e) {
    console.error("[team complete]", e);
    res.status(500).json({ error: "Failed to complete team match" });
  }
});

// GET /api/team/match/:roomName — fetch team match result (for reload)
app.get("/api/team/match/:roomName", async (req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "TeamMatch" WHERE "roomName" = $1 LIMIT 1`, req.params.roomName,
    );
    if (rows.length === 0) return res.status(404).json({ error: "Not found" });
    const m = rows[0];
    res.json({
      isTeam: true, status: m.status, winningSide: m.winningSide, verdict: m.verdict,
      teamA: JSON.parse(m.teamA), teamB: JSON.parse(m.teamB),
      eloBefore: JSON.parse(m.eloBefore ?? "{}"), eloAfter: JSON.parse(m.eloAfter ?? "{}"),
      sideAStance: m.sideAStance, topic: m.topic,
    });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/lessons/progress?userId=xxx
app.get("/api/lessons/progress", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    // completedAt is the FIRST completion (the insert is ON CONFLICT DO NOTHING),
    // which is what "where you left off" wants: the furthest you've actually got.
    const rows = await prisma.$queryRawUnsafe<{ seriesSlug: string; lessonSlug: string; completedAt: Date }[]>(
      `SELECT "seriesSlug", "lessonSlug", "completedAt" FROM "UserLessonProgress"
       WHERE "userId" = $1 ORDER BY "completedAt" DESC`, userId
    );
    res.json({ completed: rows });
  } catch (e) {
    console.error("[lessons/progress]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/lessons/complete — mark a lesson complete (idempotent)
app.post("/api/lessons/complete", async (req, res) => {
  const userId = actorId(req)!;
  const { seriesSlug, lessonSlug } = req.body;
  if (!userId || !seriesSlug || !lessonSlug) return res.status(400).json({ error: "userId, seriesSlug, lessonSlug required" });
  // A lesson that exists. Any string was stored and counted as progress.
  if (typeof seriesSlug !== "string" || typeof lessonSlug !== "string" || !findLesson(seriesSlug, lessonSlug)) {
    return res.status(404).json({ error: "No such lesson." });
  }
  try {
    const added = await prisma.$executeRawUnsafe(
      `INSERT INTO "UserLessonProgress" ("userId", "seriesSlug", "lessonSlug")
       VALUES ($1, $2, $3)
       ON CONFLICT ("userId", "seriesSlug", "lessonSlug") DO NOTHING`,
      userId, seriesSlug, lessonSlug
    );
    // Finishing a lesson is a day's practice; re-sending one already finished
    // isn't. It bumped the streak every time, so one call a day kept it alive.
    if (added === 1) bumpDailyStreak(userId).catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    console.error("[lessons/complete]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/puzzles/progress?userId=xxx
app.get("/api/puzzles/progress", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const rows = await prisma.$queryRawUnsafe<{ puzzleId: string; completedAt: Date }[]>(
      `SELECT "puzzleId", "completedAt" FROM "UserPuzzleProgress"
       WHERE "userId" = $1 ORDER BY "completedAt" DESC`, userId
    );
    // `completed` stays a bare id list — existing callers depend on that shape.
    res.json({ completed: rows.map(r => r.puzzleId), solved: rows });
  } catch (e) {
    console.error("[puzzles/progress]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/puzzles/complete — idempotent
app.post("/api/puzzles/complete", async (req, res) => {
  const userId = actorId(req)!;
  const { puzzleId } = req.body;
  if (!userId || !puzzleId) return res.status(400).json({ error: "userId and puzzleId required" });
  // A puzzle that exists, and a streak bump only for a first solve — as lessons.
  if (typeof puzzleId !== "string" || !getPuzzleById(puzzleId)) return res.status(404).json({ error: "No such puzzle." });
  try {
    const added = await prisma.$executeRawUnsafe(
      `INSERT INTO "UserPuzzleProgress" ("userId", "puzzleId")
       VALUES ($1, $2)
       ON CONFLICT ("userId", "puzzleId") DO NOTHING`,
      userId, puzzleId
    );
    if (added === 1) bumpDailyStreak(userId).catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    console.error("[puzzles/complete]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// ── Trending topics ───────────────────────────────────────────────────────────
interface TrendingTopic { headline: string; proposition: string; source: string; roomName: string; sourceUrl?: string; }
let trendingCache: { topics: TrendingTopic[]; at: number } | null = null;
const TRENDING_TTL = 60 * 60 * 1000; // 1 hour

function trendingSlug(proposition: string): string {
  return "tr-" + proposition.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/, "").slice(0, 37);
}

function extractRssHeadlines(xml: string, source: string): { title: string; source: string; url?: string }[] {
  const out: { title: string; source: string; url?: string }[] = [];
  const blocks = xml.match(/<item[\s\S]*?<\/item>/gi) ?? [];
  for (const block of blocks.slice(0, 10)) {
    const m = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
    const title = m?.[1]?.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
    const linkMatch = block.match(/<link>([^<]+)<\/link>/i) ?? block.match(/<link[^>]+href="([^"]+)"/i);
    const url = linkMatch?.[1]?.trim();
    if (title && title.length > 15) out.push({ title, source, url });
  }
  return out;
}

async function buildTrending(): Promise<TrendingTopic[]> {
  const RSS = [
    { url: "https://feeds.bbci.co.uk/news/world/rss.xml", source: "BBC" },
    { url: "https://feeds.npr.org/1001/rss.xml",          source: "NPR" },
    { url: "https://www.theguardian.com/world/rss",        source: "Guardian" },
  ];
  const settled = await Promise.allSettled(
    RSS.map(async ({ url, source }) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      try {
        const r = await fetch(url, { signal: ctrl.signal });
        return extractRssHeadlines(await r.text(), source);
      } finally { clearTimeout(t); }
    })
  );
  const headlines = settled
    .filter(r => r.status === "fulfilled")
    .flatMap(r => (r as PromiseFulfilledResult<{ title: string; source: string; url?: string }[]>).value);
  if (headlines.length === 0) return [];
  const urlMap = new Map<string, string>();
  headlines.forEach(h => { if (h.url) urlMap.set(h.title, h.url); });

  const Anthropic = (await import("@anthropic-ai/sdk")).default;
  const anthropic = new Anthropic();
  const list = headlines.map(h => `[${h.source}] ${h.title}`).join("\n");
  const prompt = `You are generating debate topics from today's news headlines. For each headline that has genuine two-sided potential (reasonable people could argue both sides), write a short balanced debate proposition in the style "Should [X]?" or "Is [X] justified?". Keep each proposition under 12 words.

Skip: natural disasters, deaths, sports results, pure entertainment, purely factual events with no ethical/policy dimension.

Return ONLY a JSON array, no markdown. Each item: {"headline":"original","proposition":"debate proposition","source":"source name"}. Return 5 to 7 items.

Headlines:\n${list}`;

  try {
    const resp = await anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 700,
      messages: [{ role: "user", content: prompt }],
    });
    const raw = resp.content[0].type === "text" ? resp.content[0].text.trim() : "[]";
    const s = raw.indexOf("["), e = raw.lastIndexOf("]");
    if (s === -1 || e === -1) return [];
    const parsed = JSON.parse(raw.slice(s, e + 1)) as Omit<TrendingTopic, "roomName">[];
    const topics: TrendingTopic[] = await Promise.all(
      parsed.map(async (t) => {
        const roomName = trendingSlug(t.proposition);
        const room = await prisma.room.upsert({
          where: { name: roomName },
          update: {},
          create: { name: roomName, proposition: t.proposition, creatorId: null, isPrivate: false } as any,
        });

        const existingChannels = await prisma.channel.count({ where: { roomId: room.id } });
        if (existingChannels === 0) {
          await prisma.$executeRawUnsafe(`UPDATE "Room" SET "stanceCooldown" = 60 WHERE "id" = $1`, room.id).catch(() => {});
          const [debateSection, resourceSection] = await Promise.all([
            prisma.section.create({ data: { name: "Debate", roomId: room.id, order: 0 } }),
            prisma.section.create({ data: { name: "Resources", roomId: room.id, order: 1 } }),
          ]);
          const generalChannel = await (prisma as any).channel.create({ data: { name: "general", roomId: room.id, sectionId: debateSection.id, order: 0 } });
          await (prisma as any).channel.createMany({
            data: [
              { name: "for",       roomId: room.id, sectionId: debateSection.id,   order: 1 },
              { name: "against",   roomId: room.id, sectionId: debateSection.id,   order: 2 },
              { name: "evidence",  roomId: room.id, sectionId: resourceSection.id, order: 0 },
              { name: "off-topic", roomId: room.id, sectionId: resourceSection.id, order: 1 },
            ],
          });
          await (prisma as any).poll.create({
            data: { roomId: room.id, channelId: generalChannel.id, question: "Should this debate be structured?", options: ["Structured", "Open"], createdBy: "system" },
          });
        }

        const sourceUrl = urlMap.get(t.headline);
        return { ...t, roomName, ...(sourceUrl ? { sourceUrl } : {}) };
      })
    );
    return topics;
  } catch { return []; }
}

app.get("/api/trending", trendingLimiter, async (_req, res) => {
  try {
    if (trendingCache && Date.now() - trendingCache.at < TRENDING_TTL) {
      return res.json({ topics: trendingCache.topics });
    }
    const topics = await buildTrending();
    trendingCache = { topics, at: Date.now() };
    res.json({ topics });
  } catch (e) {
    console.error("[trending]", e);
    res.json({ topics: [] });
  }
});

// GET /api/leaderboard — top users by ELO
app.get("/api/leaderboard", async (req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT u.id, u.username, u.elo,
         COALESCE(wins.count, 0)::int AS wins,
         COALESCE(losses.count, 0)::int AS losses,
         (SELECT COUNT(*)::int FROM "CompetitiveMatch" cm
            WHERE cm.status='complete' AND (cm."isRapid" IS NOT TRUE) AND cm."tournamentId" IS NULL
              AND (cm."challengerId" = u.id OR cm."challengedId" = u.id)) AS "battleMatches"
       FROM "User" u
       -- Rapid rounds are excluded from both halves. This board ranks battle
       -- ELO, but the record beside it used to count every completed match a
       -- player had, so rapid wins inflated a Battle Grounds record.
       LEFT JOIN (
         SELECT "winnerId" AS uid, COUNT(*)::int AS count FROM "CompetitiveMatch"
          WHERE status='complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL AND "winnerId" IS NOT NULL
          GROUP BY "winnerId"
       ) wins ON wins.uid = u.id
       -- A match with no winner is a draw. The old CASE resolved NULL to the
       -- ELSE branch and charged the challenged player with a loss for it.
       LEFT JOIN (
         SELECT uid, COUNT(*)::int AS count FROM (
           SELECT "challengerId" AS uid, "winnerId" FROM "CompetitiveMatch"
            WHERE status='complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL
           UNION ALL
           SELECT "challengedId" AS uid, "winnerId" FROM "CompetitiveMatch"
            WHERE status='complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL
         ) x WHERE "winnerId" IS NOT NULL AND "winnerId" <> uid GROUP BY uid
       ) losses ON losses.uid = u.id
       -- Parenthesised deliberately: AND binds tighter than OR, so appending the
       -- tombstone filter to the end would still admit any deleted account whose
       -- elo had moved — which is every deleted account worth hiding.
       WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND (u.elo != 1200 OR wins.count IS NOT NULL)
       ORDER BY u.elo DESC LIMIT 25`,
    );
    res.json(rows.map(r => ({ ...r, wins: Number(r.wins), losses: Number(r.losses), elo: Number(r.elo), battleMatches: Number(r.battleMatches ?? 0) })));
  } catch (e) {
    console.error("[leaderboard]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/arena-leaderboard — top arena players by arena ELO
app.get("/api/arena-leaderboard", async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT u.id, u.username, u."arenaElo" AS elo,
         COALESCE(w.count, 0)::int AS wins,
         COALESCE(l.count, 0)::int AS losses
       FROM "User" u
       JOIN (SELECT "userId", COUNT(*) AS c FROM "ArenaMatch" WHERE "ranked" = true GROUP BY "userId") am ON am."userId" = u.id
       LEFT JOIN (SELECT "userId" AS uid, COUNT(*)::int AS count FROM "ArenaMatch" WHERE "winner" = 'human' AND "ranked" = true GROUP BY "userId") w ON w.uid = u.id
       LEFT JOIN (SELECT "userId" AS uid, COUNT(*)::int AS count FROM "ArenaMatch" WHERE "winner" = 'bot'   AND "ranked" = true GROUP BY "userId") l ON l.uid = u.id
       WHERE u."deletedAt" IS NULL AND NOT u."isBot"
       ORDER BY u."arenaElo" DESC LIMIT 25`,
    ).catch(() => [] as any[]);
    res.json(rows.map(r => ({ ...r, wins: Number(r.wins), losses: Number(r.losses), elo: Number(r.elo) })));
  } catch (e) {
    console.error("[arena-leaderboard]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Tournaments (Grounds Pro hosts; anyone plays) ───────────────────────────
//
// The product rule decides the shape of this feature. Pro sells improvement,
// insight, convenience and status — never outcomes — so a bracket must not be a
// way to buy rating. Tournament matches are therefore UNRANKED: they are real
// judged debates that move no ELO on any ladder. What Pro buys is the hosting —
// running the thing, naming it, choosing the claim — and what a champion wins is
// status, which the product is allowed to sell.
//
// Entering is free and open to anyone through the Battle Grounds gate, because
// charging to compete would be selling the outcome by the back door.

const TOURNAMENT_SIZES = [4, 8] as const;

// A bracket is fully determined by its size: round 1 has size/2 matches, and each
// round halves. Slots are 0-indexed within a round, and the winners of slots 2k
// and 2k+1 meet in slot k of the next round.
const roundsFor = (size: number) => Math.log2(size);

// Joins, leaves and the start all change who is in a bracket; they take this
// per-tournament lock so each sees the others' result whole.
const tournamentLockKey = (id: string) => `tournament:${id}`;

async function tournamentRow(id: string): Promise<any | null> {
  const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "Tournament" WHERE id = $1 LIMIT 1`, id);
  return rows[0] ?? null;
}

// Build one match: a room, a CompetitiveMatch carrying the tournament id (which
// is what makes it unranked), and the proposition bar the room renders.
async function createTournamentMatch(t: any, round: number, slot: number, aId: string, bId: string): Promise<string> {
  const roomName = `trn-${String(t.id).slice(-6)}-r${round}s${slot}`;
  const wc = parseWinCondition(t.winCondition);
  // The sides were decided when the bracket was drawn, so they're read off the
  // fixture rather than assumed.
  const [fx] = await prisma.$queryRawUnsafe<any[]>(
    `SELECT "stanceA" FROM "TournamentMatch" WHERE "tournamentId"=$1 AND round=$2 AND slot=$3 LIMIT 1`,
    t.id, round, slot);
  const stanceA = fx?.stanceA === "negative" ? "negative" : "affirmative";
  const stanceB = stanceA === "affirmative" ? "negative" : "affirmative";
  const matchConfig = JSON.stringify({
    isCompetitive: true,
    tournamentId: t.id,
    challengerId: aId, challengedId: bId,
    challengerStance: stanceA, challengedStance: stanceB,
    topic: t.claim,
    propositionId: t.propositionId ?? null,
    categoryId: t.categoryId ?? null,
    ...wc,
  });

  await prisma.$executeRawUnsafe(
    // Ownerless, like a Rapid round: the host isn't a party to this match and
    // owner powers (delete voids it, a password locks a player out) aren't theirs.
    `INSERT INTO "Room" (id, name, "isPrivate", "creatorId") VALUES ($1, $1, false, NULL)
     ON CONFLICT (id) DO NOTHING`, roomName);
  await prisma.$executeRawUnsafe(`UPDATE "Room" SET "matchConfig" = $2 WHERE id = $1`, roomName, matchConfig);
  for (const uid of [aId, bId]) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "RoomMember" (id,"userId","roomId",role) VALUES ($1,$2,$3,'PARTICIPANT')
       ON CONFLICT DO NOTHING`, `${roomName}-${uid}`, uid, roomName).catch(() => {});
  }
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch"
       ("id","challengeId","challengerId","challengedId","challengerStance","challengedStance",
        "roomName","challengerEloBefore","challengedEloBefore","propositionId","categoryId","tournamentId")
     VALUES (gen_random_uuid()::text,NULL,$1,$2,$7,$8,$3,1200,1200,$4,$5,$6)
     ON CONFLICT DO NOTHING`,
    aId, bId, roomName, t.propositionId ?? null, t.categoryId ?? null, t.id, stanceA, stanceB);

  try {
    const names = await prisma.$queryRawUnsafe<{ id: string; username: string }[]>(
      `SELECT id, username FROM "User" WHERE id = ANY($1::text[])`, [aId, bId]);
    const nm = (id: string) => names.find(n => n.id === id)?.username ?? "Debater";
    await createProposition({ roomName, matchType: "1v1", sideA: [aId], sideB: [bId], labelA: nm(aId), labelB: nm(bId) });
  } catch (e) { console.error("[tournament proposition]", e); }

  await prisma.$executeRawUnsafe(
    `UPDATE "TournamentMatch" SET "roomName" = $3, status = 'active'
     WHERE "tournamentId" = $1 AND round = $2 AND slot = $4`, t.id, round, roomName, slot);

  for (const uid of [aId, bId]) {
    for (const sid of userSockets.get(uid) ?? []) {
      io.to(sid).emit("tournamentMatchReady", { tournamentId: t.id, roomName, round, slot });
    }
  }
  return roomName;
}

// Called when a tournament match finishes. Records the winner, and when both
// halves of a pairing are in, opens the next round. Idempotent: it only ever
// writes a match that is still pending a winner.
async function advanceTournament(tournamentId: string, roomName: string, winnerId: string | null): Promise<void> {
  try {
    const t = await tournamentRow(tournamentId);
    if (!t || t.status !== "running") return;

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `UPDATE "TournamentMatch" SET "winnerId" = $2, status = 'complete'
       WHERE "tournamentId" = $1 AND "roomName" = $3 AND "winnerId" IS NULL
       RETURNING round, slot`, tournamentId, winnerId, roomName);
    if (!rows.length || !winnerId) return;          // already settled, or a draw/void
    const { round, slot } = rows[0];

    const totalRounds = roundsFor(Number(t.size));
    if (Number(round) >= totalRounds) {
      await prisma.$executeRawUnsafe(
        `UPDATE "Tournament" SET status = 'complete', "championId" = $2, "completedAt" = NOW()
         WHERE id = $1 AND status = 'running'`, tournamentId, winnerId);
      io.emit("tournamentComplete", { tournamentId, championId: winnerId });
      return;
    }

    // The other half of this pairing. Both must be decided before the next
    // match exists, so whichever finishes second is the one that opens it.
    const sibling = Number(slot) % 2 === 0 ? Number(slot) + 1 : Number(slot) - 1;
    const sibRows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT "winnerId" FROM "TournamentMatch" WHERE "tournamentId" = $1 AND round = $2 AND slot = $3 LIMIT 1`,
      tournamentId, round, sibling);
    const sibWinner = sibRows[0]?.winnerId ?? null;
    if (!sibWinner) return;

    const nextRound = Number(round) + 1;
    const nextSlot = Math.floor(Number(slot) / 2);
    const [aId, bId] = Number(slot) % 2 === 0 ? [winnerId, sibWinner] : [sibWinner, winnerId];

    // Claim the next match before building it, so two concurrent completions
    // can't both open the same fixture.
    const claimed = await prisma.$executeRawUnsafe(
      `UPDATE "TournamentMatch" SET "playerA" = $4, "playerB" = $5
       WHERE "tournamentId" = $1 AND round = $2 AND slot = $3 AND "playerA" IS NULL`,
      tournamentId, nextRound, nextSlot, aId, bId);
    if (claimed === 0) return;
    await createTournamentMatch(t, nextRound, nextSlot, aId, bId);
  } catch (e) {
    console.error("[advanceTournament]", e);
  }
}

// GET /api/tournaments — everything worth showing: open to join, in progress,
// and recently finished.
app.get("/api/tournaments", async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT t.*, u.username AS "hostName", c.username AS "championName",
              (SELECT COUNT(*)::int FROM "TournamentEntrant" e WHERE e."tournamentId" = t.id) AS entrants
       FROM "Tournament" t
       JOIN "User" u ON u.id = t."hostId"
       LEFT JOIN "User" c ON c.id = t."championId"
       WHERE t.status <> 'cancelled'
       ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'running' THEN 1 ELSE 2 END,
                t."createdAt" DESC
       LIMIT 30`);
    res.json(rows.map(r => ({
      id: r.id, name: r.name, claim: r.claim, size: Number(r.size), status: r.status,
      hostId: r.hostId, hostName: r.hostName, entrants: Number(r.entrants), isPrivate: !!r.isPrivate,
      championId: r.championId ?? null, championName: r.championName ?? null,
      winCondition: r.winCondition, createdAt: r.createdAt,
    })));
  } catch (e) {
    console.error("[GET /api/tournaments]", e);
    res.status(500).json({ error: "Couldn't load tournaments." });
  }
});

// GET /api/tournaments/:id — one tournament with its entrants and full bracket.
app.get("/api/tournaments/:id", async (req, res) => {
  try {
    const t = await tournamentRow(String(req.params.id));
    if (!t) return res.status(404).json({ error: "No such tournament." });
    const [entrants, matches, host, champ] = await Promise.all([
      prisma.$queryRawUnsafe<any[]>(
        `SELECT e."userId", e.seed, u.username, u."isPro"
         FROM "TournamentEntrant" e JOIN "User" u ON u.id = e."userId"
         WHERE e."tournamentId" = $1 ORDER BY e.seed ASC NULLS LAST, e."joinedAt" ASC`, t.id),
      prisma.$queryRawUnsafe<any[]>(
        `SELECT m.round, m.slot, m."playerA", m."playerB", m."roomName", m."winnerId", m.status, m."stanceA",
                a.username AS "playerAName", b.username AS "playerBName"
         FROM "TournamentMatch" m
         LEFT JOIN "User" a ON a.id = m."playerA"
         LEFT JOIN "User" b ON b.id = m."playerB"
         WHERE m."tournamentId" = $1 ORDER BY m.round ASC, m.slot ASC`, t.id),
      prisma.$queryRawUnsafe<any[]>(`SELECT username FROM "User" WHERE id = $1`, t.hostId),
      t.championId
        ? prisma.$queryRawUnsafe<any[]>(`SELECT username FROM "User" WHERE id = $1`, t.championId)
        : Promise.resolve([] as any[]),
    ]);
    res.json({
      id: t.id, name: t.name, claim: t.claim, size: Number(t.size), status: t.status,
      hostId: t.hostId, hostName: host[0]?.username ?? "Host", isPrivate: !!t.isPrivate,
      championId: t.championId ?? null, championName: champ[0]?.username ?? null,
      winCondition: t.winCondition, rounds: roundsFor(Number(t.size)),
      entrants: entrants.map(e => ({ userId: e.userId, username: e.username, isPro: !!e.isPro, seed: e.seed })),
      matches: matches.map(m => ({
        round: Number(m.round), slot: Number(m.slot),
        playerA: m.playerA, playerB: m.playerB,
        playerAName: m.playerAName ?? null, playerBName: m.playerBName ?? null,
        roomName: m.roomName ?? null, winnerId: m.winnerId ?? null, status: m.status,
        stanceA: m.stanceA === "negative" ? "negative" : "affirmative",
      })),
    });
  } catch (e) {
    console.error("[GET /api/tournaments/:id]", e);
    res.status(500).json({ error: "Couldn't load that tournament." });
  }
});

// POST /api/tournaments — hosting is the paid half.
app.post("/api/tournaments", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  if (!(await userIsPro(userId))) {
    return res.status(402).json({ error: "Hosting a tournament is a Grounds Pro feature.", code: "pro_only" });
  }
  const { name, propositionId, claim, size, winCondition, isPrivate, password } = req.body as {
    name?: string; propositionId?: string; claim?: string; size?: number; winCondition?: any;
    isPrivate?: boolean; password?: string;
  };
  const n = String(name ?? "").trim().slice(0, 80);
  const sz = Number(size);
  if (!n) return res.status(400).json({ error: "Give the tournament a name." });
  if (!(TOURNAMENT_SIZES as readonly number[]).includes(sz)) {
    return res.status(400).json({ error: `Size must be one of ${TOURNAMENT_SIZES.join(", ")}.` });
  }
  // Every match in the bracket runs on the same terms. Exchanges or a clock —
  // validated here rather than trusted, since it is written into every room.
  const wcIn = winCondition ?? { type: "exchanges", limit: 10 };
  let wcOut: any;
  if (wcIn.type === "time") {
    const mins = Math.min(30, Math.max(3, Number(wcIn.minutes) || 10));
    wcOut = { type: "time", minutes: mins };
  } else {
    const lim = Math.min(20, Math.max(4, Number(wcIn.limit) || 10));
    wcOut = { type: "exchanges", limit: lim };
  }
  const priv = !!isPrivate;
  const rawPw = String(password ?? "");
  if (priv && rawPw.length < 4) {
    return res.status(400).json({ error: "A private tournament needs a password of at least 4 characters." });
  }
  try {
    // Resolve a curated claim server-side from its id, exactly as challenges do,
    // so "from the library" can't be spoofed by sending matching text.
    let text = String(claim ?? "").trim().slice(0, 300);
    let categoryId: string | null = null;
    if (propositionId) {
      const pr = await prisma.$queryRawUnsafe<any[]>(
        `SELECT text, "categoryId" FROM "Proposition" WHERE id = $1 AND status = 'live' LIMIT 1`, propositionId);
      if (!pr.length) return res.status(400).json({ error: "That claim isn't available." });
      text = pr[0].text; categoryId = pr[0].categoryId;
    }
    if (!text) return res.status(400).json({ error: "Pick a claim to debate." });

    const pwHash = priv ? await bcrypt.hash(rawPw, 10) : null;
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO "Tournament" ("hostId",name,claim,"propositionId","categoryId",size,"winCondition",status,"isPrivate",password)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8,$9) RETURNING id`,
      userId, n, text, propositionId ?? null, categoryId, sz, JSON.stringify(wcOut), priv, pwHash);
    const id = rows[0].id;
    // The host is in their own bracket — otherwise a 4-player tournament needs
    // four other people before it can start.
    await prisma.$executeRawUnsafe(
      `INSERT INTO "TournamentEntrant" ("tournamentId","userId") VALUES ($1,$2)`, id, userId);

    // Draw the whole bracket now, empty. The shape — how many bouts, which feeds
    // which, and the side each seat argues — is the thing entrants want to see
    // BEFORE they commit, so it exists from creation rather than from kickoff.
    const totalRounds = roundsFor(sz);
    for (let round = 1; round <= totalRounds; round++) {
      const slots = sz / Math.pow(2, round);
      for (let slot = 0; slot < slots; slot++) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "TournamentMatch" ("tournamentId",round,slot,status,"stanceA")
           VALUES ($1,$2,$3,'pending','affirmative')
           ON CONFLICT ("tournamentId",round,slot) DO NOTHING`, id, round, slot);
      }
    }
    res.json({ id });
  } catch (e) {
    console.error("[POST /api/tournaments]", e);
    res.status(500).json({ error: "Couldn't create that tournament." });
  }
});

// POST /api/tournaments/:id/join — free to enter.
//
// A PUBLIC bracket sits behind the same Training Grounds gate as the rest of
// competitive play, so an open bracket isn't filled by accounts that have never
// argued. A PRIVATE one doesn't: the password is already the filter, and it is a
// stronger one than the gate — somebody had to be told it. Gating a host's own
// invite-only bracket only stopped them bringing in the person they invited.
app.post("/api/tournaments/:id/join", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  try {
    const t = await tournamentRow(String(req.params.id));
    if (!t) return res.status(404).json({ error: "No such tournament." });
    if (t.status !== "open") return res.status(409).json({ error: "That tournament has already started." });

    // Invite-only: the password is the invitation. The host never needs it.
    // Checked BEFORE the gate, so a private bracket never leaks its eligibility
    // requirements to someone who couldn't get in anyway.
    if (t.isPrivate && t.hostId !== userId) {
      // The same per-(user, room) brake as room passwords — bracket passwords
      // had only the global request limit between them and a guessing loop.
      const pwKey = `tournament:${t.id}`;
      if (pwBlocked(userId, pwKey)) return res.status(429).json({ error: "Too many attempts. Wait a minute and try again." });
      const given = String((req.body as any)?.password ?? "");
      const ok = t.password ? await bcrypt.compare(given, t.password) : false;
      if (!ok) { pwRecordFail(userId, pwKey); return res.status(403).json({ error: "That password doesn't match.", code: "bad_password" }); }
      pwClear(userId, pwKey);
    }

    if (!t.isPrivate) {
      const elig = await battleEligibility(userId);
      if (!elig.eligible) {
        return res.status(403).json({ error: "Finish your Battle Grounds entry requirements first.", reason: "locked", eligibility: elig });
      }
    }

    // Count and insert under the tournament's lock, re-reading its status there.
    // Count-then-insert let two joiners both take the last seat: size+1
    // entrants, and a bracket that could never start (start needs exactly size).
    const out = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, tournamentLockKey(t.id));
      const [cur] = await tx.$queryRawUnsafe<any[]>(`SELECT status FROM "Tournament" WHERE id = $1`, t.id);
      if (cur?.status !== "open") return { err: "That tournament has already started." };
      const [{ n }] = await tx.$queryRawUnsafe<any[]>(
        `SELECT COUNT(*)::int AS n FROM "TournamentEntrant" WHERE "tournamentId" = $1`, t.id);
      if (Number(n) >= Number(t.size)) return { err: "That bracket is full." };
      const added = await tx.$executeRawUnsafe(
        `INSERT INTO "TournamentEntrant" ("tournamentId","userId") VALUES ($1,$2)
         ON CONFLICT ("tournamentId","userId") DO NOTHING`, t.id, userId);
      if (added === 0) return { err: "You're already in this one." };
      return { entrants: Number(n) + 1 };
    });
    if ("err" in out) return res.status(409).json({ error: out.err });
    res.json({ ok: true, entrants: out.entrants, size: Number(t.size) });
  } catch (e) {
    console.error("[tournament join]", e);
    res.status(500).json({ error: "Couldn't join that tournament." });
  }
});

// POST /api/tournaments/:id/bracket — the host draws it.
//
// Who meets whom, and which side each seat argues. Set before the bracket
// starts, and visible to everyone as soon as it is set, so an entrant knows the
// draw and their side before committing rather than discovering both at kickoff.
app.post("/api/tournaments/:id/bracket", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  try {
    const t = await tournamentRow(String(req.params.id));
    if (!t) return res.status(404).json({ error: "No such tournament." });
    if (t.hostId !== userId) return res.status(403).json({ error: "Only the host can draw the bracket." });
    if (t.status !== "open") return res.status(409).json({ error: "It has already started." });

    const size = Number(t.size);
    const { pairings, stances } = req.body as {
      pairings?: { a: string | null; b: string | null; stanceA?: string }[];
      stances?: Record<string, string>;      // "round:slot" -> stance for later rounds
    };

    if (Array.isArray(pairings)) {
      if (pairings.length !== size / 2) {
        return res.status(400).json({ error: `A ${size}-player bracket has ${size / 2} opening bouts.` });
      }
      const entrants = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "userId" FROM "TournamentEntrant" WHERE "tournamentId" = $1`, t.id);
      const valid = new Set(entrants.map(e => e.userId));
      const used = new Set<string>();
      for (const p of pairings) {
        for (const id of [p.a, p.b]) {
          if (id == null) continue;
          if (!valid.has(id)) return res.status(400).json({ error: "Someone in that draw isn't entered." });
          // A player in two bouts would break the bracket the moment it ran.
          if (used.has(id)) return res.status(400).json({ error: "Each entrant can only appear once." });
          used.add(id);
        }
      }
      for (let slot = 0; slot < pairings.length; slot++) {
        const p = pairings[slot];
        const st = p.stanceA === "negative" ? "negative" : "affirmative";
        await prisma.$executeRawUnsafe(
          `UPDATE "TournamentMatch" SET "playerA"=$3,"playerB"=$4,"stanceA"=$5
           WHERE "tournamentId"=$1 AND round=1 AND slot=$2`,
          t.id, slot, p.a ?? null, p.b ?? null, st);
      }
    }

    // Later rounds have no players yet, but their sides can still be fixed —
    // "the winner of Bout 1 argues FOR" is knowable before the winner is.
    if (stances && typeof stances === "object") {
      for (const [key, val] of Object.entries(stances)) {
        const [r, s] = String(key).split(":").map(Number);
        if (!Number.isInteger(r) || !Number.isInteger(s) || r < 1 || s < 0) continue;
        await prisma.$executeRawUnsafe(
          `UPDATE "TournamentMatch" SET "stanceA"=$4 WHERE "tournamentId"=$1 AND round=$2 AND slot=$3`,
          t.id, r, s, val === "negative" ? "negative" : "affirmative");
      }
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("[tournament bracket]", e);
    res.status(500).json({ error: "Couldn't save that draw." });
  }
});

// POST /api/tournaments/:id/leave — only before it starts.
app.post("/api/tournaments/:id/leave", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  try {
    const t = await tournamentRow(String(req.params.id));
    if (!t) return res.status(404).json({ error: "No such tournament." });
    if (t.status !== "open") return res.status(409).json({ error: "It has already started." });
    if (t.hostId === userId) return res.status(400).json({ error: "The host can cancel it, but can't leave it." });
    // Under the tournament's lock, so a leave can't land mid-start. And the
    // seat they were drawn into empties with them: a player who left stayed in
    // the host's draw, was seated at the start anyway, and the newest entrant
    // was left out.
    const left = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, tournamentLockKey(t.id));
      const [cur] = await tx.$queryRawUnsafe<any[]>(`SELECT status FROM "Tournament" WHERE id = $1`, t.id);
      if (cur?.status !== "open") return false;
      await tx.$executeRawUnsafe(
        `DELETE FROM "TournamentEntrant" WHERE "tournamentId" = $1 AND "userId" = $2`, t.id, userId);
      await tx.$executeRawUnsafe(
        `UPDATE "TournamentMatch" SET "playerA" = NULL WHERE "tournamentId" = $1 AND round = 1 AND "playerA" = $2`, t.id, userId);
      await tx.$executeRawUnsafe(
        `UPDATE "TournamentMatch" SET "playerB" = NULL WHERE "tournamentId" = $1 AND round = 1 AND "playerB" = $2`, t.id, userId);
      return true;
    });
    if (!left) return res.status(409).json({ error: "It has already started." });
    res.json({ ok: true });
  } catch (e) {
    console.error("[tournament leave]", e);
    res.status(500).json({ error: "Couldn't leave that tournament." });
  }
});

// POST /api/tournaments/:id/start — host only, and only on a full bracket.
// Seeds by shuffle: the matches are unranked, so seeding by rating would import
// the ladder into a format that deliberately isn't on it.
app.post("/api/tournaments/:id/start", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  try {
    const t = await tournamentRow(String(req.params.id));
    if (!t) return res.status(404).json({ error: "No such tournament." });
    if (t.hostId !== userId) return res.status(403).json({ error: "Only the host can start it." });
    if (t.status !== "open") return res.status(409).json({ error: "It has already started." });

    const size = Number(t.size);

    // Read the entrants, settle the draw and claim the start under the
    // tournament's lock, so no join or leave lands in between. The claim comes
    // LAST: it used to come before the draw was checked, so an incomplete draw
    // returned an error with the tournament already marked running — stuck,
    // with no matches, for good.
    const planned = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, tournamentLockKey(t.id));
      const entrants = await tx.$queryRawUnsafe<any[]>(
        `SELECT "userId" FROM "TournamentEntrant" WHERE "tournamentId" = $1 ORDER BY "joinedAt" ASC`, t.id);
      if (entrants.length !== size) return { err: `Needs all ${size} players — ${entrants.length} so far.` };
      const entered = new Set<string>(entrants.map((e) => e.userId));

      // The fixtures already exist — they were drawn when the tournament was
      // created. If the host arranged the opening round, that draw stands, for
      // players still entered. Any other seat is filled from whoever is left,
      // so a host who never opened the bracket editor still gets a working
      // tournament.
      const opening = await tx.$queryRawUnsafe<any[]>(
        `SELECT slot, "playerA", "playerB" FROM "TournamentMatch"
         WHERE "tournamentId" = $1 AND round = 1 ORDER BY slot ASC`, t.id);
      const seat = (id: string | null) => (id && entered.has(id) ? id : null);
      const placed = new Set<string>();
      for (const m of opening) { for (const id of [seat(m.playerA), seat(m.playerB)]) if (id) placed.add(id); }
      const spare = entrants.map((e) => e.userId).filter((id) => !placed.has(id));
      for (let i = spare.length - 1; i > 0; i--) {            // Fisher-Yates
        const j = Math.floor(Math.random() * (i + 1));
        [spare[i], spare[j]] = [spare[j], spare[i]];
      }
      let next = 0;
      const draw: { slot: number; a: string; b: string }[] = [];
      for (const m of opening) {
        const a = seat(m.playerA) ?? spare[next++];
        const b = seat(m.playerB) ?? spare[next++];
        draw.push({ slot: Number(m.slot), a, b });
      }
      if (draw.some((d) => !d.a || !d.b)) return { err: "The draw is incomplete — every seat needs a player." };

      // Claim the start, so a double-click can't build two brackets.
      const claimed = await tx.$executeRawUnsafe(
        `UPDATE "Tournament" SET status='running', "startedAt"=NOW() WHERE id=$1 AND status='open'`, t.id);
      if (claimed === 0) return { err: "It has already started." };
      return { draw };
    });
    if ("err" in planned) return res.status(409).json({ error: planned.err });
    const draw = planned.draw;

    let seed = 1;
    for (const d of draw) {
      for (const uid of [d.a, d.b]) {
        await prisma.$executeRawUnsafe(
          `UPDATE "TournamentEntrant" SET seed = $3 WHERE "tournamentId" = $1 AND "userId" = $2`, t.id, uid, seed++);
      }
      await prisma.$executeRawUnsafe(
        `UPDATE "TournamentMatch" SET "playerA"=$3,"playerB"=$4 WHERE "tournamentId"=$1 AND round=1 AND slot=$2`,
        t.id, d.slot, d.a, d.b);
      await createTournamentMatch(t, 1, d.slot, d.a, d.b);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("[tournament start]", e);
    res.status(500).json({ error: "Couldn't start that tournament." });
  }
});

// DELETE /api/tournaments/:id — the host can call it off before it starts.
app.delete("/api/tournaments/:id", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  try {
    const t = await tournamentRow(String(req.params.id));
    if (!t) return res.status(404).json({ error: "No such tournament." });
    if (t.hostId !== userId) return res.status(403).json({ error: "Only the host can cancel it." });
    if (t.status !== "open") return res.status(409).json({ error: "It has already started." });
    await prisma.$executeRawUnsafe(`UPDATE "Tournament" SET status='cancelled' WHERE id=$1`, t.id);
    res.json({ ok: true });
  } catch (e) {
    console.error("[tournament cancel]", e);
    res.status(500).json({ error: "Couldn't cancel that tournament." });
  }
});

// ─── Leaderboards ────────────────────────────────────────────────────────────
//
// One shape for every board, so Community can render them all the same way and
// new boards cost a SQL block rather than an endpoint. Each board's SQL yields
// (id, username, isPro, value, detail); the wrapper below does ranking, ties,
// the caller's own row, and the cohort total.
//
// Two rules every board here obeys, which the older single-purpose endpoints did
// not: deleted accounts are excluded (a tombstoned user was still publicly
// ranked), and RANK() is used so equal scores genuinely tie instead of one being
// arbitrarily placed above the other.

type BoardDef = { label: string; unit: string; blurb: string; sql: string };

const LEADERBOARDS: Record<string, BoardDef> = {
  // Ranked 1v1. Wins/losses count ranked matches only — rapid has its own board.
  battle: {
    label: "Battle Grounds", unit: "elo",
    blurb: "Ranked 1v1, opponent of your choosing.",
    sql: `SELECT u.id, u.username, u."isPro", u.elo::float8 AS value,
                 (COALESCE(w.n,0)::text || '–' || COALESCE(l.n,0)::text) AS detail
          FROM "User" u
          LEFT JOIN (SELECT "winnerId" AS uid, COUNT(*)::int AS n FROM "CompetitiveMatch"
                      WHERE status='complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL AND "winnerId" IS NOT NULL
                      GROUP BY "winnerId") w ON w.uid = u.id
          LEFT JOIN (SELECT uid, COUNT(*)::int AS n FROM (
                       SELECT "challengerId" AS uid, "winnerId" FROM "CompetitiveMatch"
                        WHERE status='complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL
                       UNION ALL
                       SELECT "challengedId", "winnerId" FROM "CompetitiveMatch"
                        WHERE status='complete' AND ("isRapid" IS NOT TRUE) AND "tournamentId" IS NULL
                     ) x WHERE "winnerId" IS NOT NULL AND "winnerId" <> uid GROUP BY uid) l ON l.uid = u.id
          WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND (u.elo <> 1200 OR w.n IS NOT NULL)`,
  },
  rapid: {
    label: "Rapid Fire", unit: "elo",
    blurb: "Queued against whoever disagrees.",
    sql: `SELECT u.id, u.username, u."isPro", u."rapidElo"::float8 AS value,
                 (COALESCE(w.n,0)::text || '–' || COALESCE(l.n,0)::text) AS detail
          FROM "User" u
          JOIN (SELECT "challengerId" AS uid FROM "CompetitiveMatch" WHERE status='complete' AND "isRapid"=TRUE
                UNION SELECT "challengedId" FROM "CompetitiveMatch" WHERE status='complete' AND "isRapid"=TRUE
               ) played ON played.uid = u.id
          LEFT JOIN (SELECT "winnerId" AS uid, COUNT(*)::int AS n FROM "CompetitiveMatch"
                      WHERE status='complete' AND "isRapid"=TRUE AND "winnerId" IS NOT NULL
                      GROUP BY "winnerId") w ON w.uid = u.id
          LEFT JOIN (SELECT uid, COUNT(*)::int AS n FROM (
                       SELECT "challengerId" AS uid, "winnerId" FROM "CompetitiveMatch" WHERE status='complete' AND "isRapid"=TRUE
                       UNION ALL
                       SELECT "challengedId", "winnerId" FROM "CompetitiveMatch" WHERE status='complete' AND "isRapid"=TRUE
                     ) x WHERE "winnerId" IS NOT NULL AND "winnerId" <> uid GROUP BY uid) l ON l.uid = u.id
          WHERE u."deletedAt" IS NULL AND NOT u."isBot"`,
  },
  arena: {
    label: "Training Grounds", unit: "elo",
    blurb: "Ranked practice against the bots.",
    sql: `SELECT u.id, u.username, u."isPro", u."arenaElo"::float8 AS value,
                 (COALESCE(w.n,0)::text || '–' || COALESCE(l.n,0)::text) AS detail
          FROM "User" u
          JOIN (SELECT "userId" AS uid FROM "ArenaMatch" WHERE ranked = TRUE GROUP BY "userId") am ON am.uid = u.id
          LEFT JOIN (SELECT "userId" AS uid, COUNT(*)::int AS n FROM "ArenaMatch"
                      WHERE winner='human' AND ranked=TRUE GROUP BY "userId") w ON w.uid = u.id
          LEFT JOIN (SELECT "userId" AS uid, COUNT(*)::int AS n FROM "ArenaMatch"
                      WHERE winner='bot' AND ranked=TRUE GROUP BY "userId") l ON l.uid = u.id
          WHERE u."deletedAt" IS NULL AND NOT u."isBot"`,
  },
  // The headline quality number. Must match what a profile shows, which is the
  // claim score (only once 3 claims are rated) PLUS the ranked-arena bonus.
  grounds: {
    label: "Grounds Score", unit: "pts",
    blurb: "How well your claims hold up when they're checked.",
    sql: `WITH cred AS (
            SELECT "claimantId" AS uid,
                   COUNT(*) FILTER (WHERE status <> 'PENDING')::int AS total,
                   COALESCE(SUM(relevance) FILTER (WHERE status = 'SUPPORTED'), 0)::float8 AS sw,
                   COUNT(*) FILTER (WHERE status = 'REFUTED')::int AS refuted
            FROM "Claim" GROUP BY "claimantId"
          ),
          bonus AS (
            SELECT "userId" AS uid, COALESCE(SUM("scoreImpact") FILTER (WHERE ranked = TRUE), 0)::float8 AS b
            FROM "ArenaMatch" GROUP BY "userId"
          )
          SELECT u.id, u.username, u."isPro",
                 ROUND((
                   (CASE WHEN COALESCE(c.total,0) >= 3
                         THEN GREATEST(0, COALESCE(c.sw,0) * 2 - COALESCE(c.refuted,0) * 3)
                         ELSE 0 END) + COALESCE(b.b,0)
                 )::numeric, 1)::float8 AS value,
                 (COALESCE(c.total,0)::text || ' claim' || CASE WHEN COALESCE(c.total,0) = 1 THEN '' ELSE 's' END || ' checked') AS detail
          FROM "User" u
          LEFT JOIN cred c ON c.uid = u.id
          LEFT JOIN bonus b ON b.uid = u.id
          WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND (COALESCE(c.total,0) >= 3 OR COALESCE(b.b,0) <> 0)`,
  },
  // The two boards this product is actually about. A mind that moved is the
  // outcome the whole thing exists to produce, counted from both ends.
  openmind: {
    label: "Open Minds", unit: "changed",
    blurb: "Claims you took the opposite side of after debating them. Changing your mind counts for you here, not against.",
    // DISTINCT claim, not row count: BeliefChange logs every movement, so
    // flipping one position back and forth would otherwise mint a score. And it
    // requires a room, because the blurb says "after debating them" — a quiet
    // correction in the deck is not a mind changed by an argument.
    sql: `SELECT u.id, u.username, u."isPro", COUNT(DISTINCT bc."propositionId")::float8 AS value,
                 ('across ' || COUNT(DISTINCT bc."roomName")::text || ' debate' || CASE WHEN COUNT(DISTINCT bc."roomName") = 1 THEN '' ELSE 's' END) AS detail
          FROM "BeliefChange" bc
          JOIN "User" u ON u.id = bc."userId"
          WHERE bc."fromStance" <> bc."toStance" AND bc."roomName" IS NOT NULL
            AND u."deletedAt" IS NULL AND NOT u."isBot"
          GROUP BY u.id, u.username, u."isPro"`,
  },
  persuader: {
    label: "Persuaders", unit: "minds",
    blurb: "Opponents who came round to your side of the claim after debating you.",
    // Credit only when the opponent moved TOWARD the side you were arguing.
    // Counting any flip credited you for driving someone further away, which is
    // the opposite of persuasion. agree maps to affirmative, disagree to
    // negative — the same mapping the room uses to deal sides.
    // DISTINCT (person, claim) so one opponent oscillating can't farm your score.
    sql: `SELECT u.id, u.username, u."isPro",
                 COUNT(DISTINCT (bc."userId", bc."propositionId"))::float8 AS value,
                 ('across ' || COUNT(DISTINCT bc."roomName")::text || ' debate' || CASE WHEN COUNT(DISTINCT bc."roomName") = 1 THEN '' ELSE 's' END) AS detail
          FROM "BeliefChange" bc
          JOIN "CompetitiveMatch" cm ON cm."roomName" = bc."roomName"
          JOIN "User" u ON u.id = CASE WHEN cm."challengerId" = bc."userId"
                                       THEN cm."challengedId" ELSE cm."challengerId" END
          WHERE bc."fromStance" <> bc."toStance"
            AND (cm."challengerId" = bc."userId" OR cm."challengedId" = bc."userId")
            AND u."deletedAt" IS NULL AND NOT u."isBot"
            AND bc."toStance" = CASE
                  WHEN (CASE WHEN cm."challengerId" = bc."userId"
                             THEN cm."challengedStance" ELSE cm."challengerStance" END) = 'affirmative'
                  THEN 'agree' ELSE 'disagree' END
          GROUP BY u.id, u.username, u."isPro"`,
  },
  streak: {
    label: "Streaks", unit: "days",
    blurb: "Consecutive days showing up to argue.",
    sql: `SELECT u.id, u.username, u."isPro", u."dailyStreak"::float8 AS value,
                 ('best ' || u."longestStreak"::text) AS detail
          FROM "User" u
          WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND u."dailyStreak" > 0`,
  },
};

// Where one user sits on every board. Runs each board's own SQL, so a profile
// and the Community board can never quote different positions for the same
// person — the drift that already existed between the ladder pages and the
// ranks printed on a profile.
async function standingsFor(userId: string) {
  const entries = Object.entries(LEADERBOARDS);
  const rows = await Promise.all(entries.map(([, def]) =>
    prisma.$queryRawUnsafe<any[]>(
      `WITH cohort AS (${def.sql}),
       ranked AS (
         SELECT c.*, RANK() OVER (ORDER BY c.value DESC) AS rank, COUNT(*) OVER () AS total
         FROM cohort c
       )
       SELECT rank::int AS rank, total::int AS total, value, detail FROM ranked WHERE id = $1`,
      userId,
    ).catch(() => [] as any[])));
  return entries.map(([key, def], i) => {
    const r = rows[i][0];
    return {
      key, label: def.label, unit: def.unit, blurb: def.blurb,
      // null rank means "not in this cohort" — unranked, which is not the same
      // as last and must not render as a position.
      rank: r ? Number(r.rank) : null,
      total: r ? Number(r.total) : null,
      value: r ? Number(r.value) : null,
      detail: r?.detail ?? "",
    };
  });
}

app.get("/api/users/:id/standings", heavyReadLimiter, async (req, res) => {
  try {
    res.json(await standingsFor(String(req.params.id)));
  } catch (e) {
    console.error("[GET /api/users/:id/standings]", e);
    res.status(500).json({ error: "Couldn't load standings." });
  }
});

app.get("/api/leaderboards", async (_req, res) => {
  res.json(Object.entries(LEADERBOARDS).map(([key, b]) => ({ key, label: b.label, unit: b.unit, blurb: b.blurb })));
});

app.get("/api/leaderboards/:board", heavyReadLimiter, async (req, res) => {
  // The board name selects a fixed SQL block from the map above — it is never
  // interpolated into a query, so an unknown name is a 404, not an injection.
  // hasOwnProperty, not a bare lookup: "constructor" and "toString" inherit from
  // Object.prototype, pass a truthiness check, and would then splice `undefined`
  // into the SQL for a 500 instead of a 404.
  const key = String(req.params.board);
  const def = Object.prototype.hasOwnProperty.call(LEADERBOARDS, key) ? LEADERBOARDS[key] : undefined;
  if (!def) return res.status(404).json({ error: "No such leaderboard" });

  const limit = Math.min(50, Math.max(5, Number(req.query.limit ?? 25) || 25));
  const me = actorId(req) ?? "";
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `WITH cohort AS (${def.sql}),
       ranked AS (
         SELECT c.*, RANK() OVER (ORDER BY c.value DESC) AS rank, COUNT(*) OVER () AS total
         FROM cohort c
       )
       -- The hard LIMIT is not redundant with "rank <= $1". RANK() ties share a
       -- number, so on a board where thousands sit on the same value (a one-day
       -- streak, one changed mind) every one of them is rank 1 and the whole
       -- cohort would come back for a top-25 request.
       --
       -- The caller's row sorts FIRST, not by rank: it is the one row that must
       -- survive the cut, and when they rank below the fold it would otherwise
       -- be the first thing truncated. The +1 is its slot. Display order is
       -- restored below.
       SELECT * FROM ranked
        WHERE rank <= $1 OR id = $2
        ORDER BY (id = $2) DESC, rank ASC, username ASC
        LIMIT $1 + 1`,
      limit, me,
    );
    const shape = (r: any) => ({
      id: r.id, username: r.username, isPro: !!r.isPro,
      value: Number(r.value), detail: r.detail ?? "", rank: Number(r.rank),
    });
    const top = rows.filter(r => Number(r.rank) <= limit).map(shape)
      .sort((a, b) => a.rank - b.rank || a.username.localeCompare(b.username));
    const mine = rows.find(r => r.id === me);
    res.json({
      board: req.params.board, label: def.label, unit: def.unit, blurb: def.blurb,
      total: rows.length ? Number(rows[0].total) : 0,
      rows: top,
      // null when the caller isn't in this board's cohort — unranked is not last.
      me: mine ? shape(mine) : null,
    });
  } catch (e) {
    console.error(`[GET /api/leaderboards/${req.params.board}]`, e);
    res.status(500).json({ error: "Couldn't load that leaderboard." });
  }
});

// GET /api/arena/claims — the vetted, two-sided LIVE claims a ranked (ELO-earning)
// arena match can be built on, grouped by category. Free-text topics stay allowed
// in the UI but only these earn ELO.
app.get("/api/arena/claims", async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<{ id: string; text: string; categoryId: string }[]>(
      `SELECT id, text, "categoryId" FROM "Proposition" WHERE status = 'live' ORDER BY "categoryId", text LIMIT 300`,
    );
    const byCat = new Map<string, { id: string; text: string }[]>();
    for (const r of rows) {
      const label = categoryLabel(r.categoryId);
      if (!byCat.has(label)) byCat.set(label, []);
      byCat.get(label)!.push({ id: r.id, text: r.text });
    }
    res.json(Array.from(byCat, ([category, claims]) => ({ category, claims })));
  } catch (e) {
    console.error("[arena/claims]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/live-matches — in-progress competitive 1v1 and team matches, watchable
app.get("/api/live-matches", async (_req, res) => {
  try {
    const [compRows, teamRows] = await Promise.all([
      prisma.$queryRawUnsafe<any[]>(
        `SELECT cm."roomName", cm."challengerId", cm."challengedId", cm."isRapid",
                cm."challengerStance", cm."challengedStance", cm."createdAt",
                (cm."tournamentId" IS NOT NULL) AS "isTournament",
                COALESCE(c.claim, p.text) AS topic
         FROM "CompetitiveMatch" cm
         LEFT JOIN "Challenge" c ON cm."challengeId" = c.id
         LEFT JOIN "Proposition" p ON p.id = cm."propositionId"
         WHERE cm.status = 'active'
         ORDER BY cm."createdAt" DESC LIMIT 40`,
      ).catch(() => [] as any[]),
      prisma.$queryRawUnsafe<any[]>(
        `SELECT "roomName", topic, "teamSize", "sideAStance", "teamA", "teamB", "createdAt", ladder
         FROM "TeamMatch" WHERE status = 'active' ORDER BY "createdAt" DESC LIMIT 40`,
      ).catch(() => [] as any[]),
    ]);

    // Gather all participant ids to resolve usernames + elo in one query
    const ids = new Set<string>();
    for (const r of compRows) { ids.add(r.challengerId); ids.add(r.challengedId); }
    for (const r of teamRows) {
      try { (JSON.parse(r.teamA) as string[]).forEach(id => ids.add(id)); } catch {}
      try { (JSON.parse(r.teamB) as string[]).forEach(id => ids.add(id)); } catch {}
    }
    const users = ids.size
      ? await prisma.$queryRawUnsafe<{ id: string; username: string; elo: number; rapidElo: number; teamElo: number }[]>(
          `SELECT id, username, elo, "rapidElo", "teamElo" FROM "User" WHERE id = ANY($1::text[])`, [...ids],
        ).catch(() => [] as any[])
      : [];
    const uMap = new Map(users.map(u => [u.id, { username: u.username, elo: Number(u.elo ?? 1200), rapidElo: Number(u.rapidElo ?? 1200), teamElo: Number(u.teamElo ?? 1200) }]));
    // Each player's rating on the ladder this match is played on — a Rapid
    // card used to show the Battle Grounds rating, and so did a team card. A
    // bracket match is unranked: no rating is at stake, so none is shown.
    const who = (id: string, ladder: "battle" | "rapid" | "team" | "none" = "battle") => {
      const u = uMap.get(id);
      const elo = ladder === "none" ? null
        : (ladder === "rapid" ? u?.rapidElo : ladder === "team" ? u?.teamElo : u?.elo) ?? 1200;
      return { username: u?.username ?? "Player", elo };
    };
    const oppStance = (s: string) => (s === "affirmative" ? "negative" : "affirmative");
    const viewers = (roomName: string) => presence.get(roomName)?.size ?? 0;

    const matches = [
      ...compRows.map(r => ({
        type: "1v1" as const,
        roomName: r.roomName,
        topic: r.topic ?? "Debate",
        // Lets a caller show one mode's rounds without a second endpoint —
        // the Rapid home would otherwise advertise Battle Grounds matches.
        isRapid: !!r.isRapid,
        isTournament: !!r.isTournament,
        teamSize: 1,
        sideAStance: r.challengerStance,
        sideBStance: r.challengedStance,
        sideA: [who(r.challengerId, r.isRapid ? "rapid" : r.isTournament ? "none" : "battle")],
        sideB: [who(r.challengedId, r.isRapid ? "rapid" : r.isTournament ? "none" : "battle")],
        participantIds: [r.challengerId, r.challengedId],
        viewers: viewers(r.roomName),
        startedAt: r.createdAt,
      })),
      ...teamRows.map(r => {
        const teamA: string[] = (() => { try { return JSON.parse(r.teamA); } catch { return []; } })();
        const teamB: string[] = (() => { try { return JSON.parse(r.teamB); } catch { return []; } })();
        return {
          type: "team" as const,
          roomName: r.roomName,
          topic: r.topic ?? "Debate",
          isRapid: false,                       // rapid is 1v1 only
          teamSize: Number(r.teamSize ?? teamA.length),
          sideAStance: r.sideAStance,
          sideBStance: oppStance(r.sideAStance),
          sideA: teamA.map((id) => who(id, r.ladder === "team" ? "team" : "battle")),
          sideB: teamB.map((id) => who(id, r.ladder === "team" ? "team" : "battle")),
          participantIds: [...teamA, ...teamB],
          viewers: viewers(r.roomName),
          startedAt: r.createdAt,
        };
      }),
    ];

    // Drop matches whose room no longer exists. A deleted room now retires its
    // match status, but this also clears any historical ghost left 'active' by an
    // earlier deletion — nothing to watch, and the card would link to a dead room.
    const roomNames = matches.map((m) => m.roomName);
    const existingRooms = roomNames.length
      ? await prisma.$queryRawUnsafe<{ name: string }[]>(
          `SELECT name FROM "Room" WHERE name = ANY($1::text[])`, roomNames,
        ).catch(() => [] as any[])
      : [];
    const existing = new Set(existingRooms.map((r) => r.name));
    const liveMatches = matches.filter((m) => existing.has(m.roomName));

    // Surface the highest-rated / most-watched matches first
    const prominence = (m: typeof matches[number]) => {
      const maxElo = Math.max(0, ...[...m.sideA, ...m.sideB].map(p => p.elo ?? 0));
      return m.viewers * 10000 + maxElo;
    };
    liveMatches.sort((a, b) => prominence(b) - prominence(a));

    // Attach the live proposition bar so cards can show who's ahead.
    const stats = await propositionStats(liveMatches.map((m) => m.roomName));
    const enriched = liveMatches.map((m) => {
      const s = stats.get(m.roomName);
      return {
        ...m,
        priceA: s?.priceA ?? 0.5,
        priceB: s ? 1 - s.priceA : 0.5,
        labelA: s?.labelA ?? null,
        labelB: s?.labelB ?? null,
      };
    });
    res.json(enriched);
  } catch (e) {
    console.error("[live-matches]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/arena-result/:roomName
app.get("/api/arena-result/:roomName", async (req, res) => {
  try {
    const userId = actorId(req);
    if (!userId) return res.status(401).json({ error: "Not authenticated." });
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "ArenaMatch" WHERE "roomName" = $1 LIMIT 1`,
      req.params.roomName,
    );
    if (rows.length === 0) return res.status(404).json({ error: "No result" });
    const row = rows[0];
    // Arena rooms are one-player and private; this used to return any match to
    // anyone who knew (or guessed) a room name. Same "authenticated but never
    // checked ownership" shape as the holes found in the authz review.
    if (row.userId !== userId) return res.status(403).json({ error: "Not your match." });
    // Custom opponents aren't in the client's static BOTS list, so the result
    // screen can't name them by id — send the name along.
    let botName: string | null = null;
    if (!isBuiltinBot(row.botId)) {
      const b = await prisma.$queryRawUnsafe<{ name: string }[]>(
        `SELECT name FROM "CustomBot" WHERE id = $1 LIMIT 1`, row.botId);
      botName = b[0]?.name ?? "Custom opponent";
    }
    res.json({ winner: row.winner, verdict: row.verdict, scoreImpact: Number(row.scoreImpact), botId: row.botId, botName, ranked: !!row.ranked });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/arena-judge — idempotent: returns existing result if already judged
const arenaRowPayload = (row: any) =>
  ({ winner: row.winner, verdict: row.verdict, scoreImpact: Number(row.scoreImpact), botId: row.botId, ranked: !!row.ranked });

app.post("/api/arena-judge", aiRouteLimiter, async (req, res) => {
  try {
    const userId = actorId(req)!;
    const { roomName, forfeit = false, forcedWinner } = req.body as {
      roomName: string; forfeit?: boolean; forcedWinner?: "human" | "bot";
    };
    if (!roomName) return res.status(400).json({ error: "roomName required" });

    const roomRows = await prisma.$queryRawUnsafe<{ creatorId: string | null }[]>(
      `SELECT "creatorId" FROM "Room" WHERE name = $1 AND name LIKE 'arena-%' LIMIT 1`,
      roomName,
    );
    if (roomRows.length === 0) return res.status(404).json({ error: "Room not found" });
    // Arena/bot rooms are single-participant: the creator IS the human debater.
    // Gate on ownership so nobody can bank a match (and, when ranked, ELO) onto
    // their own account off a room they never debated in — nor lock a victim's
    // result via the ON CONFLICT DO NOTHING insert below by judging it first.
    // Checked BEFORE returning a stored result: a visitor used to get the
    // owner's verdict back, rendered as "You Won!/You Lost" with their score.
    if (roomRows[0].creatorId && roomRows[0].creatorId !== userId) {
      return res.status(403).json({ error: "Only the room's debater can complete this match" });
    }

    const out = await settleArenaMatch(roomName, userId, {
      forfeit: forfeit === true,
      forcedWinner: forcedWinner === "human" || forcedWinner === "bot" ? forcedWinner : undefined,
    });
    if (out.kind === "unavailable") {
      return res.status(503).json({ error: "The judge couldn't reach a decision — try again in a moment.", code: "judge_unavailable" });
    }
    if (out.kind === "missing") return res.status(404).json({ error: "Room not found" });
    res.json(out.payload);
  } catch (e) {
    console.error("[arena-judge]", e);
    res.status(500).json({ error: "Server error" });
  }
});

type ArenaSettle =
  | { kind: "settled"; payload: any }
  | { kind: "unavailable" }
  | { kind: "missing" };

// ─── Abandoned Training Grounds matches ──────────────────────────────────────
// Bot matches end only when the player's page calls the judge — at the
// exchange limit, the clock, the bar, or Forfeit. Close the tab first and the
// match stayed open forever: for a RANKED match that made walking away the way
// to never take a loss, the same reflex sweepAbandonedBattleMatches exists to
// break for Battle Grounds. Same answer here, on the merits, not as a forfeit:
//   - argued in, then silent for ARENA_ABANDON_SILENCE_MS → judged on the
//     transcript that exists, by the same settle the player's own call uses;
//   - never said a word, for ARENA_EMPTY_TTL_MS → removed. Nothing was played,
//     so there's no result to record — a loss for opening a room would be wrong.
// A judge outage leaves the match for the next pass.
const ARENA_ABANDON_SILENCE_MS = 30 * 60_000;     // longer than the longest clock (30 min)
const ARENA_EMPTY_TTL_MS = 24 * 60 * 60_000;
// Overridable so scripts/verify-arena.ts can watch a real pass without waiting.
const ARENA_ABANDON_SWEEP_MS = Number(process.env.ARENA_ABANDON_SWEEP_MS) || 5 * 60_000;

async function sweepAbandonedArenaMatches(): Promise<void> {
  try {
    const stale = await prisma.$queryRawUnsafe<{ name: string; id: string; creatorId: string; spoke: boolean; quietMs: number }[]>(
      `SELECT r.name, r.id, r."creatorId",
              EXISTS (SELECT 1 FROM "Message" m WHERE m."roomId" = r.id AND m."userId" = r."creatorId") AS spoke,
              (EXTRACT(EPOCH FROM (NOW() - COALESCE(
                 (SELECT MAX(m."createdAt") FROM "Message" m WHERE m."roomId" = r.id), r."createdAt"))) * 1000)::float8 AS "quietMs"
         FROM "Room" r
        WHERE r."isBotRoom" = true AND r.name LIKE 'arena-%' AND r."creatorId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "ArenaMatch" am WHERE am."roomName" = r.name)
          AND COALESCE((SELECT MAX(m."createdAt") FROM "Message" m WHERE m."roomId" = r.id), r."createdAt")
              < NOW() - ($1::int * INTERVAL '1 millisecond')
        ORDER BY r."createdAt"
        LIMIT 10`,
      ARENA_ABANDON_SILENCE_MS,
    );
    for (const room of stale) {
      if (!room.spoke) {
        if (room.quietMs < ARENA_EMPTY_TTL_MS) continue;
        // Re-checked in the delete itself, so a first message that lands
        // between the select and here keeps the room.
        await prisma.$transaction([
          prisma.$executeRawUnsafe(
            `DELETE FROM "Message" WHERE "roomId" = $1
               AND NOT EXISTS (SELECT 1 FROM "Message" m WHERE m."roomId" = $1 AND m."userId" = $2)`, room.id, room.creatorId),
          prisma.$executeRawUnsafe(
            `DELETE FROM "Room" WHERE id = $1
               AND NOT EXISTS (SELECT 1 FROM "Message" m WHERE m."roomId" = $1)
               AND NOT EXISTS (SELECT 1 FROM "ArenaMatch" am WHERE am."roomName" = $2)`, room.id, room.name),
        ]).catch((e) => console.error("[arena abandon] remove", room.name, e));
        console.log("[arena abandon] removed empty", room.name);
        continue;
      }
      const out = await settleArenaMatch(room.name, room.creatorId, { sweep: true }).catch((e) => {
        console.error("[arena abandon] settle", room.name, e);
        return null;
      });
      if (out?.kind === "settled") {
        // A page still open on it (a tab left in the background) shows the result.
        io.to(room.name).emit("arenaSettled", out.payload);
        console.log("[arena abandon] judged", room.name);
      }
    }
  } catch (e) { console.error("[sweepAbandonedArenaMatches]", e); }
}

// Settle a Training Grounds match: judge it, record it once, apply rating and
// streak. Shared by the player's own judge call and the abandoned-match sweep,
// so a match nobody comes back to ends the same way one that's finished does.
//
// The client's forcedWinner is never taken on trust. It's how the room reports
// that the proposition bar crossed the match's threshold, and the bar is the
// server's own number (scoreMatch) — so it's recomputed here, and honoured only
// if it agrees. Unranked matches used to take it as given: a POST with
// forcedWinner:"human" on an empty room recorded a win, and every unranked win
// counts toward the Arena medals.
async function settleArenaMatch(
  roomName: string,
  userId: string,
  opts: { forfeit?: boolean; forcedWinner?: "human" | "bot"; sweep?: boolean } = {},
): Promise<ArenaSettle> {
  const roomRows = await prisma.$queryRawUnsafe<{ id: string; botId: string | null; matchConfig: string | null }[]>(
    `SELECT id, "botId", "matchConfig" FROM "Room" WHERE name = $1 LIMIT 1`,
    roomName,
  );
  if (roomRows.length === 0) return { kind: "missing" };

  const existing = await prisma.$queryRawUnsafe<any[]>(
    `SELECT * FROM "ArenaMatch" WHERE "roomName" = $1 LIMIT 1`,
    roomName,
  );
  if (existing.length > 0) return { kind: "settled", payload: arenaRowPayload(existing[0]) };
  const roomDbId = roomRows[0].id;
  const botId = roomRows[0].botId ?? roomName.replace("arena-", "").split("-")[0];
  if (!botId) return { kind: "missing" };
  // Ranked was decided at room creation (server-authoritative): true only for a
  // vetted live claim. Unranked practice never touches ELO or the leaderboard.
  let ranked = false;
  let mcPropositionId: string | null = null;
  let threshold: number | null = null;
  try {
    const mc = JSON.parse(roomRows[0].matchConfig ?? "{}");
    ranked = !!mc.ranked;
    // Denormalised onto the match row so the category survives room deletion,
    // which destroys matchConfig and leaves this row orphaned.
    mcPropositionId = typeof mc.propositionId === "string" ? mc.propositionId : null;
    if (mc.type === "proposition") threshold = parseWinCondition(JSON.stringify(mc)).threshold ?? null;
  } catch { /* unranked */ }
  let mcCategoryId: string | null = null;
  if (mcPropositionId) {
    const pr = await prisma.$queryRawUnsafe<{ categoryId: string }[]>(
      `SELECT "categoryId" FROM "Proposition" WHERE id = $1 LIMIT 1`, mcPropositionId,
    ).catch(() => [] as any[]);
    mcCategoryId = pr[0]?.categoryId ?? null;
  }

  // The outcome reflects the transcript, never the client's word. A forcedWinner
  // stands only when the server's own bar agrees that it crossed this match's
  // threshold (an honest crossing always does — it's the number the room
  // read). Otherwise it's dropped and judgeMatch decides on the scored-claim
  // rubric, which an empty room can't win. A forfeit always stands: you may
  // concede.
  let verifiedWinner: "human" | "bot" | undefined;
  if (opts.forcedWinner && threshold != null) {
    const score = await scoreMatch(roomDbId, botId, prisma).catch(() => 50);
    if (opts.forcedWinner === "human" && score >= threshold) verifiedWinner = "human";
    if (opts.forcedWinner === "bot" && score <= 100 - threshold) verifiedWinner = "bot";
  }
  let result: Awaited<ReturnType<typeof judgeMatch>>;
  try {
    result = await judgeMatch(roomDbId, roomName, userId, botId, prisma, !!opts.forfeit, verifiedWinner);
  } catch (e) {
    if (e instanceof JudgeUnavailableError) return { kind: "unavailable" };
    throw e;
  }

  const recorded = await prisma.$executeRawUnsafe(
    `INSERT INTO "ArenaMatch" ("id","roomName","userId","botId","winner","verdict","scoreImpact","ranked","categoryId","propositionId")
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT ("roomName") DO NOTHING`,
    roomName, userId, result.botId, result.winner, result.verdict, result.scoreImpact, ranked, mcCategoryId, mcPropositionId,
  );
  // Only the call whose insert landed settles the match. The lookup above
  // runs seconds before the judge returns, so parallel calls all passed it —
  // and each then applied its own ELO change: one win, several rating gains.
  if (recorded === 0) {
    const [row] = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "ArenaMatch" WHERE "roomName" = $1 LIMIT 1`, roomName);
    if (row) return { kind: "settled", payload: arenaRowPayload(row) };
  }

  // Training counts toward the daily streak, not just chatting — when the
  // player finished it. A sweep settling it later would credit whatever day
  // the sweep happened to run on.
  if (!opts.sweep) bumpDailyStreak(userId).catch(() => {});

  // Update the user's arena ELO against a tier-scaled bot rating (tier 1→1200 … tier 5→2000).
  // RANKED matches only — a win on a custom topic (where the bot may hold an
  // indefensible stance) moves nothing, which is the whole anti-farm gate.
  if (ranked) {
    try {
      const tier = BOT_TIER[result.botId] ?? 3;
      const botRating = 1000 + tier * 200;
      // Read and write under a row lock: two ranked matches finishing together
      // (two tabs, or the sweep settling one while the player finishes another)
      // each read the same rating, and the second write erased the first.
      const { cur, newA } = await prisma.$transaction(async (tx) => {
        const aeRows = await tx.$queryRawUnsafe<{ arenaElo: number }[]>(
          `SELECT "arenaElo" FROM "User" WHERE id = $1 FOR UPDATE`, userId,
        );
        const cur = Number(aeRows[0]?.arenaElo ?? 1200);
        const { newA } = calcElo(cur, botRating, result.winner === "human");
        await tx.$executeRawUnsafe(`UPDATE "User" SET "arenaElo" = $1 WHERE id = $2`, newA, userId);
        return { cur, newA };
      });
      // Stamp the rating either side of this match. This is the ONLY record of
      // arena rating over time — nothing else stores it — so the curve can only
      // ever start from the first match after this shipped. Inside the existing
      // try/catch on purpose: an analytics write must never fail a played match.
      await prisma.$executeRawUnsafe(
        `UPDATE "ArenaMatch" SET "arenaEloBefore" = $2, "arenaEloAfter" = $3 WHERE "roomName" = $1`,
        roomName, cur, newA,
      );
    } catch (e) { console.error("[arena elo]", e); }
  }

  // Keep transcripts for the user's last 5 matches. This used to delete the
  // messages of the match that had JUST been judged, whenever the user had
  // more than 5 — so from a user's 6th match on, every transcript vanished at
  // the result screen, and the coach and review below it had nothing to read.
  // It's the older rooms, past the newest five, that get pruned.
  const ARENA_LOG_LIMIT = 5;
  await prisma.$executeRawUnsafe(
    `DELETE FROM "Message" WHERE "roomId" IN (
       SELECT r.id FROM "ArenaMatch" am JOIN "Room" r ON r.name = am."roomName"
        WHERE am."userId" = $1
        ORDER BY am."createdAt" DESC
        OFFSET $2)`,
    userId, ARENA_LOG_LIMIT,
  ).catch((e) => console.error("[arena prune]", e));

  // Custom opponents have no entry in the client's static BOTS list, so the
  // result screen needs the name from here to avoid rendering an unnamed match.
  let botName: string | null = null;
  if (!isBuiltinBot(result.botId)) {
    const b = await prisma.$queryRawUnsafe<{ name: string }[]>(
      `SELECT name FROM "CustomBot" WHERE id = $1 LIMIT 1`, result.botId);
    botName = b[0]?.name ?? "Custom opponent";
  }
  return { kind: "settled", payload: { ...result, ranked, botName } };
}

// Build the full profile payload (stats, medals, rubric averages) for a user.
// `includePrivate` controls whether account fields (email) are returned.
async function buildProfilePayload(
  user: { id: string; username: string; email: string; emailVerified: Date | null; bio: string | null; avatarUrl: string | null; createdAt: Date },
  includePrivate: boolean,
) {
  const uid = user.id;
  const uRows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT elo, "arenaElo", "rapidElo", "teamElo", "isPro", "avgClaimScore", "avgAccuracy", "avgRelevance", "avgEvidence", "avgLogic", "avgImpact",
            "claimsRated", "dailyStreak", "longestStreak", "featuredMedals"
     FROM "User" WHERE id = $1`, uid,
  ).catch(() => [] as any[]);
  const u0 = uRows[0] ?? {};
  const elo = Number(u0.elo ?? 1200);
  const arenaElo = Number(u0.arenaElo ?? 1200);
  // Rapid has had its own ladder and its own leaderboard for a while, but this
  // payload never returned it, so the number was invisible everywhere in the
  // client. It ships here, free, on the same card as the other two — a rating
  // the user already earned must never make its debut behind the Pro gate.
  const rapidElo = Number(u0.rapidElo ?? 1200);
  // Team play has its own ladder too (see startTeamMatchIfReady).
  const teamElo = Number(u0.teamElo ?? 1200);
  const claimAverages = {
    score:     Math.round(Number(u0.avgClaimScore ?? 0) * 10) / 10,
    accuracy:  Math.round(Number(u0.avgAccuracy   ?? 0) * 10) / 10,
    relevance: Math.round(Number(u0.avgRelevance  ?? 0) * 10) / 10,
    evidence:  Math.round(Number(u0.avgEvidence   ?? 0) * 10) / 10,
    logic:     Math.round(Number(u0.avgLogic      ?? 0) * 10) / 10,
    impact:    Math.round(Number(u0.avgImpact     ?? 0) * 10) / 10,
    rated:     Number(u0.claimsRated ?? 0),
  };
  const dailyStreak = Number(u0.dailyStreak ?? 0);
  const longestStreak = Number(u0.longestStreak ?? 0);

  const [cred, debateRows, messageRows, arenaRows, arenaStats, botsRows, teamWinRows, compWinRows, compRankRows, arenaRankRows, rapidRankRows] = await Promise.all([
    computeCredibility(uid, prisma).catch(() => null),
    prisma.$queryRawUnsafe<{ count: bigint }[]>(
      // Debates joined: group debates. Match rooms (Rapid, Battle Grounds,
      // team, brackets) have their own stats and medals and used to count here
      // too — every Rapid round was a "debate joined" toward the Debater medal.
      `SELECT COUNT(*) AS count FROM "RoomMember" rm JOIN "Room" r ON r.id = rm."roomId"
        WHERE rm."userId" = $1 AND r."isDM" = false AND r."isBotRoom" = false
          AND r.name NOT LIKE 'comp-%' AND r.name NOT LIKE 'trn-%'`,
      uid,
    ).catch(() => [{ count: 0n }]),
    prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT COUNT(*) AS count FROM "Message" WHERE "userId" = $1`,
      uid,
    ).catch(() => [{ count: 0n }]),
    prisma.$queryRawUnsafe<{ count: bigint }[]>(
      // Bot matches PLAYED — the record beside it is wins and losses from
      // ArenaMatch, so the count comes from there too. It counted bot-room
      // memberships: unfinished rooms, and other people's rooms you'd visited.
      `SELECT COUNT(*) AS count FROM "ArenaMatch" WHERE "userId" = $1`,
      uid,
    ).catch(() => [{ count: 0n }]),
    prisma.$queryRawUnsafe<{ wins: bigint; losses: bigint; bonus: number }[]>(
      // The bonus is RANKED-ONLY. Unranked Arena wins move no ELO — that gate has
      // been there since the beginning — but scoreImpact was summed unfiltered, so
      // it still fed the public Grounds Score. Custom opponents turned that into a
      // faucet: author a tier-5 persona told to concede, farm it, and the wins land
      // on the headline number on your public profile. Wins/losses stay unfiltered
      // because they're presented as "bot matches played", a practice count, not a
      // rating; only the number that feeds the score is gated.
      `SELECT
        COALESCE(SUM(CASE WHEN "winner"='human' THEN 1 ELSE 0 END),0) AS wins,
        COALESCE(SUM(CASE WHEN "winner"='bot'   THEN 1 ELSE 0 END),0) AS losses,
        COALESCE(SUM(CASE WHEN "ranked" = true THEN "scoreImpact" ELSE 0 END),0) AS bonus
       FROM "ArenaMatch" WHERE "userId" = $1`,
      uid,
    ).catch(() => [{ wins: 0n, losses: 0n, bonus: 0 }]),
    // Medal counts. "Bot Slayer" is about the curated roster ("beat every arena
    // bot" = BOT_IDS.length), but counted every distinct bot id — so ten custom
    // pushovers you wrote yourself filled it. And the win and win-rate medals
    // count practice matches, except those against an opponent you authored:
    // that persona and its tier are yours to set, the same reason those wins
    // never feed the Grounds Score.
    prisma.$queryRawUnsafe<{ count: bigint; wins: bigint; matches: bigint }[]>(
      `SELECT
         COUNT(DISTINCT CASE WHEN am."winner" = 'human' AND am."botId" = ANY($2::text[]) THEN am."botId" END) AS count,
         COUNT(*) FILTER (WHERE am."winner" = 'human') AS wins,
         COUNT(*) AS matches
       FROM "ArenaMatch" am
       WHERE am."userId" = $1
         AND NOT EXISTS (SELECT 1 FROM "CustomBot" cb WHERE cb.id = am."botId" AND cb."ownerId" = $1)`,
      uid, BOT_IDS,
    ).catch(() => [{ count: 0n, wins: 0n, matches: 0n }]),
    prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT COUNT(*) AS count FROM "TeamMatch"
       WHERE status = 'complete' AND (
         (jsonb_exists("teamA"::jsonb, $1) AND "winningSide" = 'A') OR
         (jsonb_exists("teamB"::jsonb, $1) AND "winningSide" = 'B')
       )`,
      uid,
    ).catch(() => [{ count: 0n }]),
    // 1v1 wins by ladder. "Duelist (1v1)" sits beside the Ranked Ladder and
    // counted every CompetitiveMatch win: Rapid rounds (minutes long, its own
    // ladder) and unranked bracket matches a host can stage. Battle Grounds
    // wins only now — Rapid wins earn their own medal, and battle counts how
    // many ranked 1v1s were finished at all.
    prisma.$queryRawUnsafe<{ count: bigint; rapid: bigint; battle: bigint }[]>(
      `SELECT COUNT(*) FILTER (WHERE "winnerId" = $1 AND "isRapid" IS NOT TRUE AND "tournamentId" IS NULL) AS count,
              COUNT(*) FILTER (WHERE "winnerId" = $1 AND "isRapid" = TRUE) AS rapid,
              COUNT(*) FILTER (WHERE "isRapid" IS NOT TRUE AND "tournamentId" IS NULL) AS battle
         FROM "CompetitiveMatch"
        WHERE status = 'complete' AND ("challengerId" = $1 OR "challengedId" = $1)`,
      uid,
    ).catch(() => [{ count: 0n, rapid: 0n, battle: 0n }]),
    // Competitive (Battle Grounds) rank by ELO, over the same cohort the leaderboard
    // shows: rated players — elo moved off the 1200 default, or has a completed win.
    prisma.$queryRawUnsafe<any[]>(
      `WITH cohort AS (
         SELECT u.id, u.elo FROM "User" u
         WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND (u.elo <> 1200
            OR EXISTS (SELECT 1 FROM "CompetitiveMatch" cm
                        WHERE cm.status = 'complete' AND (cm."isRapid" IS NOT TRUE) AND cm."tournamentId" IS NULL AND cm."winnerId" = u.id))
       ),
       r AS (SELECT id, RANK() OVER (ORDER BY elo DESC) AS rank, COUNT(*) OVER () AS total FROM cohort)
       SELECT rank::int AS rank, total::int AS total FROM r WHERE id = $1`, uid,
    ).catch(() => [] as any[]),
    // Arena rank by arena ELO, over players with at least one ranked arena match.
    prisma.$queryRawUnsafe<any[]>(
      `WITH cohort AS (
         SELECT u.id, u."arenaElo" AS elo FROM "User" u
         WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND EXISTS (SELECT 1 FROM "ArenaMatch" am WHERE am."userId" = u.id AND am."ranked" = true)
       ),
       r AS (SELECT id, RANK() OVER (ORDER BY elo DESC) AS rank, COUNT(*) OVER () AS total FROM cohort)
       SELECT rank::int AS rank, total::int AS total FROM r WHERE id = $1`, uid,
    ).catch(() => [] as any[]),
    // Rapid rank, over players who have finished at least one Rapid round —
    // the same cohort the Rapid leaderboard already uses.
    prisma.$queryRawUnsafe<any[]>(
      `WITH cohort AS (
         SELECT u.id, u."rapidElo" AS elo FROM "User" u
         WHERE u."deletedAt" IS NULL AND NOT u."isBot" AND EXISTS (
           SELECT 1 FROM "CompetitiveMatch" cm
            WHERE cm.status = 'complete' AND cm."isRapid" = true
              AND (cm."challengerId" = u.id OR cm."challengedId" = u.id)
         )
       ),
       r AS (SELECT id, RANK() OVER (ORDER BY elo DESC) AS rank, COUNT(*) OVER () AS total FROM cohort)
       SELECT rank::int AS rank, total::int AS total FROM r WHERE id = $1`, uid,
    ).catch(() => [] as any[]),
  ]);
  const as = arenaStats[0] as any;
  const arenaWins = Number(as?.wins ?? 0);
  const arenaLosses = Number(as?.losses ?? 0);
  const stats = {
    debateCount: Number((debateRows[0] as any)?.count ?? 0),
    messageCount: Number((messageRows[0] as any)?.count ?? 0),
    arenaMatchCount: Number((arenaRows[0] as any)?.count ?? 0),
    arenaWins,
    arenaLosses,
    arenaBonus: Math.round(Number(as?.bonus ?? 0) * 10) / 10,
    dailyStreak,
    longestStreak,
  };

  const accountAgeDays = Math.floor((Date.now() - new Date(user.createdAt).getTime()) / 86400000);
  const medalStats: MedalStats = {
    elo,
    arenaWins: Number((botsRows[0] as any)?.wins ?? 0),
    arenaMatches: Number((botsRows[0] as any)?.matches ?? 0),
    botsDefeated: Number((botsRows[0] as any)?.count ?? 0),
    totalBots: BOT_IDS.length,
    longestStreak,
    currentStreak: dailyStreak,
    veritasScore: cred?.score ?? 0,
    supported: cred?.supported ?? 0,
    contested: cred?.contested ?? 0,
    refuted: cred?.refuted ?? 0,
    totalClaims: cred?.total ?? 0,
    avgClaimScore: claimAverages.score,
    debateCount: stats.debateCount,
    messageCount: stats.messageCount,
    teamWins: Number((teamWinRows[0] as any)?.count ?? 0),
    competitiveWins: Number((compWinRows[0] as any)?.count ?? 0),
    rapidWins: Number((compWinRows[0] as any)?.rapid ?? 0),
    battleMatches: Number((compWinRows[0] as any)?.battle ?? 0),
    accountAgeDays,
  };
  const medals = computeMedals(medalStats);

  // Featured medals: only surface ones the user has actually earned
  const earnedIds = new Set(medals.filter(m => m.earned).map(m => m.id));
  let featuredMedals: string[] = [];
  try {
    const raw = JSON.parse(u0.featuredMedals ?? "[]");
    if (Array.isArray(raw)) featuredMedals = raw.filter((id: any) => typeof id === "string" && earnedIds.has(id)).slice(0, 6);
  } catch { /* no featured selection */ }

  const publicUser = includePrivate
    ? user
    : { id: user.id, username: user.username, bio: user.bio, avatarUrl: user.avatarUrl, createdAt: user.createdAt };

  // Leaderboard positions (null = not yet on the board). Rank/total come from the
  // window-function queries above; a missing row means the user isn't in the cohort.
  const competitiveRank = compRankRows[0]?.rank != null
    ? { rank: Number(compRankRows[0].rank), total: Number(compRankRows[0].total) } : null;
  const arenaRank = arenaRankRows[0]?.rank != null
    ? { rank: Number(arenaRankRows[0].rank), total: Number(arenaRankRows[0].total) } : null;
  const rapidRank = rapidRankRows[0]?.rank != null
    ? { rank: Number(rapidRankRows[0].rank), total: Number(rapidRankRows[0].total) } : null;

  // isPro is public by design — the badge is worn, and status is the one thing
  // Pro is allowed to sell. Read from the same row the rest of this payload uses.
  const isPro = !!(u0 as any).isPro;
  return { ...publicUser, isPro, elo, arenaElo, rapidElo, teamElo, stats, claimAverages, medals, featuredMedals, competitiveRank, arenaRank, rapidRank, ...(cred ? { cred } : {}) };
}

// GET /api/users/:id/profile — profile; account fields only for the owner
//
// Other people's profiles are legitimately readable — UserProfileModal opens
// this for whoever you clicked — so the fix is not to lock the route to the
// owner, it's to stop handing a stranger the account fields. This used to pass
// includePrivate: true unconditionally, which returned email and emailVerified
// for any id an authenticated caller cared to enumerate.
app.get("/api/users/:id/profile", heavyReadLimiter, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id as string },
      select: { id: true, username: true, email: true, emailVerified: true, bio: true, avatarUrl: true, createdAt: true },
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json(await buildProfilePayload(user, actorId(req) === user.id));
  } catch (e) {
    console.error("[profile GET]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/users/by-name/:username/profile — public profile (no account fields)
app.get("/api/users/by-name/:username/profile", heavyReadLimiter, async (req, res) => {
  try {
    const user = await prisma.user.findFirst({
      where: { username: { equals: req.params.username as string, mode: "insensitive" } },
      select: { id: true, username: true, email: true, emailVerified: true, bio: true, avatarUrl: true, createdAt: true },
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json(await buildProfilePayload(user, false));
  } catch (e) {
    console.error("[public profile GET]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/users/:id/matches — a user's completed 1v1 competitive matches (most recent first)
app.get("/api/users/:id/matches", async (req, res) => {
  const uid = req.params.id;
  // ?mode=rapid|ranked narrows the window. Without it a player with a long
  // Battle Grounds history would find their rapid rounds pushed out of the
  // LIMIT entirely, so the Rapid home would show an empty record to someone
  // who has played all week.
  const mode = req.query.mode === "rapid" ? "rapid" : req.query.mode === "ranked" ? "ranked" : null;
  const modeSql = mode === "rapid" ? `AND cm."isRapid" = TRUE`
    : mode === "ranked" ? `AND cm."isRapid" IS NOT TRUE AND cm."tournamentId" IS NULL` : "";
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      // A rapid round has no Challenge row — it's paired out of the queue — so
      // its subject lives on the proposition. Without the second join every
      // rapid round in a history list just read "Debate".
      `SELECT cm."roomName", cm."challengerId", cm."challengedId", cm."winnerId", cm.verdict,
              cm."challengerEloBefore", cm."challengedEloBefore", cm."challengerEloAfter", cm."challengedEloAfter",
              cm."completedAt", cm."isRapid", (cm."tournamentId" IS NOT NULL) AS "isTournament",
              COALESCE(c.claim, p.text) AS topic,
              uc.username AS "challengerName", ud.username AS "challengedName"
       FROM "CompetitiveMatch" cm
       LEFT JOIN "Challenge" c ON cm."challengeId" = c.id
       LEFT JOIN "Proposition" p ON p.id = cm."propositionId"
       LEFT JOIN "User" uc ON uc.id = cm."challengerId"
       LEFT JOIN "User" ud ON ud.id = cm."challengedId"
       WHERE cm.status = 'complete' AND (cm."challengerId" = $1 OR cm."challengedId" = $1)
       ${modeSql}
       ORDER BY cm."completedAt" DESC NULLS LAST LIMIT 20`, uid,
    ).catch(() => [] as any[]);
    const matches = rows.map((r) => {
      const isChallenger = r.challengerId === uid;
      const eloBefore = Number((isChallenger ? r.challengerEloBefore : r.challengedEloBefore) ?? 1200);
      const eloAfter = Number((isChallenger ? r.challengerEloAfter : r.challengedEloAfter) ?? eloBefore);
      return {
        roomName: r.roomName,
        topic: r.topic ?? "Debate",
        opponentName: (isChallenger ? r.challengedName : r.challengerName) ?? "Opponent",
        won: r.winnerId === uid,
        // A settled match with nobody ahead is a draw, not a loss — `won:false`
        // alone would show it as a defeat on any history list.
        drawn: r.winnerId == null,
        isRapid: !!r.isRapid,
        // A bracket match: unranked, and labelled "Battle" on profiles before.
        isTournament: !!r.isTournament,
        eloAfter,
        eloDelta: eloAfter - eloBefore,
        verdict: r.verdict ?? "",
        completedAt: r.completedAt,
        challengerId: r.challengerId,
        challengedId: r.challengedId,
      };
    });
    res.json(matches);
  } catch (e) {
    console.error("[user matches GET]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/users/:id/profile — the owner only
//
// The write target came from the path param and was never compared to the
// caller, so any signed-in user could rewrite anyone's bio, avatar and medals
// by changing the id in the URL. The :id stays in the path because the client
// builds the URL that way, but it is now checked, not obeyed.
app.patch("/api/users/:id/profile", async (req, res) => {
  if (actorId(req) !== req.params.id) {
    return res.status(403).json({ error: "You can only edit your own profile" });
  }
  const { bio, avatarUrl, featuredMedals } = req.body as { bio?: string; avatarUrl?: string; featuredMedals?: string[] };
  try {
    const user = await prisma.user.update({
      where: { id: req.params.id },
      data: {
        ...(bio !== undefined && { bio: bio.trim().slice(0, 500) }),
        ...(avatarUrl !== undefined && { avatarUrl }),
      },
      select: { id: true, username: true, bio: true, avatarUrl: true },
    });
    // Featured medals are stored on a raw column; cap at 6 and keep only strings
    if (featuredMedals !== undefined) {
      const clean = Array.isArray(featuredMedals)
        ? featuredMedals.filter(id => typeof id === "string").slice(0, 6)
        : [];
      await prisma.$executeRawUnsafe(
        `UPDATE "User" SET "featuredMedals" = $1 WHERE id = $2`, JSON.stringify(clean), req.params.id,
      );
    }
    res.json(user);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// The people directory behind the room invite picker. Same two exclusions, same
// reason they can't be Prisma `where` clauses.
app.get("/api/users", heavyReadLimiter, async (req, res) => {
  const excludeId = (req.query.excludeId as string | undefined) ?? "";
  try {
    const users = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, username FROM "User"
        WHERE "deletedAt" IS NULL AND NOT "isBot" AND id <> $1
        ORDER BY username ASC`,
      excludeId);
    res.json(users);
  } catch (e) {
    console.error("[users list]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// ── Direct messages ───────────────────────────────────────────────────────────
// A DM room's name is `dm-<sortedIdA>-<sortedIdB>` — a canonical database key so
// the pair dedupes, not something to put in front of a user. Clients address
// conversations by partner username; these endpoints do the translation.

function dmRoomName(userIdA: string, userIdB: string): string {
  const [a, b] = [userIdA, userIdB].sort();
  return `dm-${a}-${b}`;
}

// Which read-state column is "mine" depends on the participant slot I landed in.
function dmReadField(room: { participant1Id: string | null }, userId: string): "participant1ReadAt" | "participant2ReadAt" {
  return room.participant1Id === userId ? "participant1ReadAt" : "participant2ReadAt";
}

// Messages from the other person that arrived after I last read.
function dmUnreadWhere(room: { id: string; participant1Id: string | null }, userId: string) {
  const readAt = (room as any)[dmReadField(room, userId)] as Date | null;
  return { roomId: room.id, userId: { not: userId }, ...(readAt ? { createdAt: { gt: readAt } } : {}) };
}

app.get("/api/dm/conversations", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const rooms = await prisma.room.findMany({
      where: { isDM: true, OR: [{ participant1Id: userId }, { participant2Id: userId }] },
    });
    const partnerIds = rooms
      .map((r) => (r.participant1Id === userId ? r.participant2Id : r.participant1Id))
      .filter((id): id is string => !!id);
    const partners = await prisma.user.findMany({
      where: { id: { in: partnerIds } },
      select: { id: true, username: true, avatarUrl: true },
    });
    const byId = new Map(partners.map((p) => [p.id, p]));

    const convos = (await Promise.all(rooms.map(async (r) => {
      const partnerId = r.participant1Id === userId ? r.participant2Id : r.participant1Id;
      const partner = partnerId ? byId.get(partnerId) : null;
      if (!partner) return null;                       // partner deleted — hide the thread
      const last = await prisma.message.findFirst({
        where: { roomId: r.id },
        orderBy: { createdAt: "desc" },
        select: { content: true, createdAt: true, userId: true },
      });
      const unread = await prisma.message.count({ where: dmUnreadWhere(r, userId) });
      return {
        roomName: r.name,
        partner,
        lastMessage: last ? { content: last.content, createdAt: last.createdAt, mine: last.userId === userId } : null,
        lastActivity: last?.createdAt ?? r.createdAt,
        unread,
      };
    }))).filter((c): c is NonNullable<typeof c> => !!c);

    convos.sort((a, b) => new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime());
    res.json(convos);
  } catch (e) { console.error("[dm conversations]", e); res.status(500).json({ error: "Server error" }); }
});

app.get("/api/dm/unread-count", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const rooms = await prisma.room.findMany({
      where: { isDM: true, OR: [{ participant1Id: userId }, { participant2Id: userId }] },
    });
    const counts = await Promise.all(rooms.map((r) => prisma.message.count({ where: dmUnreadWhere(r, userId) })));
    res.json({ unread: counts.reduce((a, b) => a + b, 0), conversations: counts.filter((c) => c > 0).length });
  } catch (e) { console.error("[dm unread-count]", e); res.status(500).json({ error: "Server error" }); }
});

// Resolve a partner username to its DM room, creating the room on first contact.
app.get("/api/dm/with/:username", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const partner = await prisma.user.findFirst({
      where: { username: { equals: req.params.username, mode: "insensitive" } },
      select: { id: true, username: true, avatarUrl: true },
    });
    if (!partner) return res.status(404).json({ error: "User not found" });
    if (partner.id === userId) return res.status(400).json({ error: "You can't message yourself" });

    const name = dmRoomName(userId, partner.id);
    const [a, b] = [userId, partner.id].sort();
    let room = await prisma.room.findUnique({ where: { name } });
    if (!room) {
      room = await prisma.room.create({ data: { name, isDM: true, participant1Id: a, participant2Id: b } });
      const me = await prisma.user.findUnique({ where: { id: userId }, select: { username: true } });
      const notif = await (prisma as any).notification.create({
        data: { userId: partner.id, type: "invite", roomId: room.id, roomName: `dm:${me?.username ?? userId}`, fromUserId: userId, fromUsername: me?.username ?? "Someone" },
      });
      deliverNotification(partner.id, notif);
    }
    // roomId is the DB id, which is what emitted messages carry. The client needs
    // it to tell this conversation's messages apart: joinRoom never leaves the
    // previous room, so a socket stays subscribed to every DM it has opened.
    res.json({ roomName: room.name, roomId: room.id, partner });
  } catch (e) { console.error("[dm with]", e); res.status(500).json({ error: "Server error" }); }
});

// Mark a conversation read as of now.
app.post("/api/dm/read", async (req, res) => {
  const userId = actorId(req)!;
  const { roomName } = req.body as {roomName: string };
  if (!userId || !roomName) return res.status(400).json({ error: "userId and roomName required" });
  try {
    const room = await prisma.room.findUnique({ where: { name: roomName } });
    if (!room?.isDM) return res.status(404).json({ error: "Not a DM" });
    if (room.participant1Id !== userId && room.participant2Id !== userId) return res.status(403).json({ error: "Not a participant" });
    await prisma.room.update({ where: { id: room.id }, data: { [dmReadField(room, userId)]: new Date() } as any });
    res.json({ ok: true });
  } catch (e) { console.error("[dm read]", e); res.status(500).json({ error: "Server error" }); }
});

// POST /api/bot-rooms — create a private 1v1 debate room against a bot
// ─── Billing / Pro ───────────────────────────────────────────────────────────

// Stripe webhook (raw body; registered before express.json). Flips a user's isPro
// entitlement in response to subscription lifecycle events. Hoisted so the route
// registration near the top of the file can reference it.
async function stripeWebhookHandler(req: Request, res: Response) {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(503).end();
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body as Buffer, req.headers["stripe-signature"] as string, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("[stripe webhook] bad signature:", (err as Error).message);
    return res.status(400).send("Invalid signature");
  }
  // Stripe retries a webhook until it gets a 2xx, and retries are not rare —
  // a slow response or a deploy mid-delivery is enough. Claim the event id
  // first so a duplicate becomes a no-op. The claim is released again if the
  // handler throws, otherwise a failed delivery could never be retried.
  try {
    const claimed = await prisma.$executeRawUnsafe(
      `INSERT INTO "StripeEvent" (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
      event.id, event.type);
    if (claimed === 0) return res.json({ received: true, duplicate: true });
  } catch (e) {
    console.error("[stripe webhook] could not claim event:", e);   // table missing — fail open
  }

  try {
    if (event.type === "checkout.session.completed") {
      const s = event.data.object as Stripe.Checkout.Session;
      const userId = s.client_reference_id || (s.metadata?.userId ?? null);
      const subId = (s.subscription as string) ?? null;

      // A completed session is not a paid one. Asynchronous payment methods
      // complete the session and settle later, so granting on completion alone
      // hands out Pro before any money has moved; the paid confirmation arrives
      // afterwards as checkout.session.async_payment_succeeded or a
      // subscription event, both of which are handled.
      const paid = s.payment_status === "paid" || s.payment_status === "no_payment_required";
      if (!paid) {
        console.log(`[stripe webhook] checkout ${s.id} completed unpaid (${s.payment_status}) — not granting`);
        return res.json({ received: true, unpaid: true });
      }
      // Populate the renewal date now (keyed by userId) rather than depend on the
      // ordering of the subscription.* events, which may arrive before/after this.
      let periodEnd: Date | null = null;
      if (subId && stripe) {
        try {
          const sub = await stripe.subscriptions.retrieve(subId);
          const cpe = (sub as any).current_period_end ?? (sub as any).items?.data?.[0]?.current_period_end;
          if (cpe) periodEnd = new Date(cpe * 1000);
        } catch { /* a later subscription.updated event will fill it in */ }
      }
      if (userId) {
        await prisma.$executeRawUnsafe(
          `UPDATE "User" SET "isPro" = true, "proStatus" = 'active',
             "stripeCustomerId" = COALESCE($2, "stripeCustomerId"), "stripeSubscriptionId" = $3, "proCurrentPeriodEnd" = $4 WHERE id = $1`,
          userId, (s.customer as string) ?? null, subId, periodEnd);
      }
    } else if (event.type === "customer.subscription.created" || event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      const sub = event.data.object as Stripe.Subscription;
      // Keep Pro through the dunning window (past_due) so a temporary card decline
      // doesn't instantly cut off a paying subscriber; drop it once truly inactive.
      const active = sub.status === "active" || sub.status === "trialing" || sub.status === "past_due";
      // Stripe moved current_period_end onto the subscription items in newer API
      // versions, so read the item's value when the top-level field is absent.
      const cpe = (sub as any).current_period_end ?? (sub as any).items?.data?.[0]?.current_period_end;
      const periodEnd = cpe ? new Date(cpe * 1000) : null;
      // A cancelled subscription stays 'active' until the period ends, so status
      // alone can't tell "renews on the 4th" from "ends on the 4th" — and the
      // page said "Renews" to someone who had already cancelled.
      const cancelling = !!(sub as any).cancel_at_period_end;

      // Events for one subscription can arrive out of order — a retried
      // 'updated' landing after a 'deleted' would resurrect the entitlement.
      // Each event carries the time Stripe generated it; apply only if it is at
      // least as new as the last one applied to this subscription. Equal is
      // allowed because Stripe emits several within the same second.
      const eventAt = new Date(event.created * 1000);
      await prisma.$executeRawUnsafe(
        `UPDATE "User" SET "isPro" = $2, "proStatus" = $3, "proCurrentPeriodEnd" = $4,
           "proCancelAtPeriodEnd" = $5, "proEventAt" = $6
         WHERE "stripeSubscriptionId" = $1
           AND ("proEventAt" IS NULL OR "proEventAt" <= $6)`,
        sub.id, active, sub.status, periodEnd, cancelling, eventAt);
    }
    res.json({ received: true });
  } catch (e) {
    console.error("[stripe webhook] handler error:", e);
    // Release the claim so Stripe's retry can actually re-run this event —
    // otherwise a transient failure would swallow it permanently.
    await prisma.$executeRawUnsafe(`DELETE FROM "StripeEvent" WHERE id = $1`, event.id).catch(() => {});
    res.status(500).end();
  }
}

// The recurring Price for Grounds Pro. Uses STRIPE_PRICE_ID when set; otherwise the
// product + its $10/mo price are created once — with a subscription tax code so
// Managed Payments can calculate tax — and the id cached (module + Redis) so we
// never re-create it. Returns null if Stripe isn't configured / creation fails.
let cachedProPriceId: string | null = STRIPE_PRICE_ID || null;
async function ensureProPrice(): Promise<string | null> {
  if (!stripe) return null;
  if (cachedProPriceId) return cachedProPriceId;
  try { const saved = await redis.get("stripe:pro_price_id"); if (saved) { cachedProPriceId = saved; return saved; } } catch { /* redis down */ }
  try {
    const product = await stripe.products.create({
      name: "Grounds Pro",
      description: "Unlimited Arena, AI coaching, analytics, and power-user tools.",
      tax_code: "txcd_10103100",
      default_price_data: { unit_amount: 1000, currency: "usd", recurring: { interval: "month" } },
    } as any, { apiVersion: STRIPE_PREVIEW_VERSION as any });
    const priceId = typeof product.default_price === "string" ? product.default_price : ((product.default_price as any)?.id ?? null);
    if (priceId) { cachedProPriceId = priceId; try { await redis.set("stripe:pro_price_id", priceId); } catch { /* redis down */ } }
    return priceId;
  } catch (e) { console.error("[stripe] ensureProPrice:", e); return null; }
}

// Surface Stripe's own error message (config-level, safe for the operator setting
// this up — e.g. "Managed Payments is not enabled") to the client; anything that
// isn't a Stripe error stays a generic message.
const stripeErrMsg = (e: any, fallback: string) => (String(e?.type ?? "").startsWith("Stripe") && e?.message) ? String(e.message) : fallback;

// Start a Pro subscription — returns a Stripe Checkout URL for the client to open.
app.post("/api/billing/checkout", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  if (!stripe) return res.status(503).json({ error: "Billing isn't configured yet." });
  try {
    const priceId = await ensureProPrice();
    if (!priceId) return res.status(503).json({ error: "Billing isn't configured yet." });
    const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT email, "isPro", "stripeCustomerId" FROM "User" WHERE id = $1`, userId);
    const u = rows[0]; if (!u) return res.status(404).json({ error: "User not found." });
    // Guard against a second subscription (double billing) — a churned user (isPro
    // false) can still re-subscribe; the completed checkout replaces the old sub id.
    if (u.isPro) return res.status(409).json({ error: "You're already on Grounds Pro.", code: "already_pro" });
    let customerId: string | null = u.stripeCustomerId ?? null;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: u.email ?? undefined, metadata: { userId } });
      customerId = customer.id;
      await prisma.$executeRawUnsafe(`UPDATE "User" SET "stripeCustomerId" = $2 WHERE id = $1`, userId, customerId);
    }
    // Managed Payments: Stripe handles the payment methods + tax at Checkout; it
    // requires the preview API version, pinned per-request here.
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      client_reference_id: userId,
      metadata: { userId },
      allow_promotion_codes: true,
      managed_payments: { enabled: true },
      success_url: `${BILLING_RETURN_URL}/dashboard?pro=success`,
      cancel_url: `${BILLING_RETURN_URL}/pro?canceled=1`,
    } as any, { apiVersion: STRIPE_PREVIEW_VERSION as any });
    res.json({ url: session.url });
  } catch (e) {
    console.error("[billing checkout]", e);
    res.status(500).json({ error: stripeErrMsg(e, "Couldn't start checkout.") });
  }
});

// Open the Stripe billing portal (manage / cancel the subscription).
app.post("/api/billing/portal", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  if (!stripe) return res.status(503).json({ error: "Billing isn't configured yet." });
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT "stripeCustomerId" FROM "User" WHERE id = $1`, userId);
    const customerId = rows[0]?.stripeCustomerId;
    if (!customerId) return res.status(400).json({ error: "No billing account yet." });
    const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: `${BILLING_RETURN_URL}/dashboard` });
    res.json({ url: session.url });
  } catch (e) {
    console.error("[billing portal]", e);
    res.status(500).json({ error: stripeErrMsg(e, "Couldn't open the billing portal.") });
  }
});

// Live Pro status for the client (authoritative — reads the DB, not the JWT).
app.get("/api/billing/status", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT "isPro", "proStatus", "proCurrentPeriodEnd", "proCancelAtPeriodEnd", "stripeCustomerId" FROM "User" WHERE id = $1`, userId);
    const u = rows[0] ?? {};
    res.json({
      isPro: !!u.isPro,
      status: u.proStatus ?? null,
      currentPeriodEnd: u.proCurrentPeriodEnd ?? null,
      // Whether that date is a renewal or an expiry. The page said "Renews"
      // either way, which is the wrong thing to tell someone who cancelled.
      cancelAtPeriodEnd: !!u.proCancelAtPeriodEnd,
      manageable: !!u.stripeCustomerId,
      configured: !!stripe,
    });
  } catch { res.json({ isPro: false, configured: !!stripe }); }
});

// Admin: grant / revoke Pro directly (comping + testing without a Stripe round-trip).
app.post("/api/admin/set-pro", async (req, res) => {
  const adminId = actorId(req);
  if (!adminId) return res.status(401).json({ error: "Not authenticated." });
  const admin = await prisma.user.findUnique({ where: { id: adminId }, select: { isAdmin: true } });
  if (!admin?.isAdmin) return res.status(403).json({ error: "Admins only." });
  const username = String(req.body?.username ?? "").trim();
  const makePro = req.body?.isPro === true;
  const target = await prisma.user.findFirst({ where: { username: { equals: username, mode: "insensitive" } }, select: { id: true } });
  if (!target) return res.status(404).json({ error: "No such user." });
  await prisma.$executeRawUnsafe(`UPDATE "User" SET "isPro" = $2, "proStatus" = $3 WHERE id = $1`, target.id, makePro, makePro ? "comp" : "canceled");
  res.json({ ok: true, isPro: makePro });
});

// ─── AI post-match coach (Grounds Pro) ───────────────────────────────────────
// A breakdown of how the requesting user argued in one of their finished matches.
// Pro-gated, participant-only, and cached (the AI call is a paid path).
app.get("/api/coach/:roomName", aiRouteLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  const roomName = String(req.params.roomName);
  const refresh = req.query.refresh === "1";   // Regenerate bypasses the cache
  try {
    if (!(await userIsPro(userId))) return res.status(402).json({ error: "AI coaching is a Grounds Pro feature.", code: "pro_only" });
    const room = await prisma.room.findUnique({ where: { name: roomName } });
    if (!room) return res.status(404).json({ error: "Match not found." });
    // You can only be coached on a match you actually debated in — not one you spectated.
    const member = await prisma.roomMember.findFirst({ where: { roomId: room.id, userId, role: { not: "SPECTATOR" } } });
    if (!member) return res.status(403).json({ error: "You can only get coaching for your own matches." });

    // AFTER the match, never during it. The UI only ever offers coaching from
    // the aftermath panel, but the UI is not the boundary: a Pro player could
    // call this mid-match and get an AI reading of the argument so far — what
    // landed, what to sharpen — while the rating is still live. That is an AI
    // assist inside a ranked match, which the product does not sell at any tier.
    // A team match has no CompetitiveMatch row — its state is on TeamMatch — so
    // it read as "not live" and coached a team mid-match.
    const [live] = await prisma.$queryRawUnsafe<{ status: string }[]>(
      `SELECT status FROM "CompetitiveMatch" WHERE "roomName" = $1
       UNION ALL SELECT status FROM "TeamMatch" WHERE "roomName" = $1
       LIMIT 1`, roomName);
    if (live && (live.status === "active" || live.status === "closing")) {
      return res.status(409).json({ error: "Coaching unlocks when the match ends.", code: "in_progress" });
    }
    // Same rule for ranked practice: the arena writes its ArenaMatch row when the
    // match is judged, so its absence in a bot room means it is still running.
    if ((room as any).isBotRoom) {
      const [done] = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT COUNT(*)::int AS n FROM "ArenaMatch" WHERE "roomName" = $1`, roomName);
      if (!Number(done?.n ?? 0)) {
        return res.status(409).json({ error: "Coaching unlocks when the match ends.", code: "in_progress" });
      }
    }

    const cacheKey = `coach:${room.id}:${userId}`;
    if (!refresh) { try { const cached = await redis.get(cacheKey); if (cached) return res.json(JSON.parse(cached)); } catch { /* redis down */ } }

    // A match's claim is in matchConfig; Room.proposition is null for every
    // match, so the coach was reviewing a debate without knowing what it was about.
    const topic = (room as any).proposition ?? (await matchContext(room.id))?.topic ?? null;
    const report = await coachMatch({ prisma, roomId: room.id, userId, topic });
    if (!report) return res.status(422).json({ error: "There isn't enough of your side of the debate to coach yet.", code: "too_short" });

    try { await redis.set(cacheKey, JSON.stringify(report), { EX: 60 * 60 * 24 * 7 }); } catch { /* redis down */ }
    res.json(report);
  } catch (e) {
    console.error("[coach]", e);
    res.status(500).json({ error: "Couldn't generate coaching. Try again." });
  }
});

// ─── Advanced analytics (Grounds Pro) ────────────────────────────────────────
// Descriptive statistics over data the user already earned. No AI call is made
// here and none should ever be added: MatchCoach stays the only AI analysis
// surface, and it stays post-match.
//
// SELF-ONLY BY CONSTRUCTION — there is no :id, no ?userId and no body. Every
// query is keyed on actorId(req), so there is nothing to tamper with. That is
// deliberate and stricter than the profile routes, which serve any id: per
// opponent and per topic, this is scouting material.
//
// The opponent axis and the topic axis never appear in the same query, and Rapid
// is excluded from head-to-head entirely. Rapid pairs people on a named live
// Proposition they genuinely disagree about, so "you played Bob six times on
// climate" would reconstruct Bob's private belief deck — the exact data the
// Belief Map keeps self-only.
//
// What Pro buys is the TIME dimension and the segmentation. Every current number
// (elo, arenaElo, rapidElo, Grounds Score, W/L, rubric averages) stays free on
// the dashboard and the public profile.
const ANALYTICS_MIN_RATE_N = 5;   // below this, a win rate is null rather than a headline

app.get("/api/analytics/me", heavyReadLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    if (!(await userIsPro(userId))) {
      return res.status(402).json({ error: "Advanced analytics is a Grounds Pro feature.", code: "pro_only" });
    }
    const refresh = req.query.refresh === "1";
    const cacheKey = `analytics:${userId}`;
    if (!refresh) {
      try { const c = await redis.get(cacheKey); if (c) return res.json(JSON.parse(c)); } catch { /* redis down */ }
    }

    // No per-query .catch(): a failed query must not render as a chart of zeros
    // on a paid page. The outer catch 500s and the client shows its error branch.
    const [ratingRows, rubricLifetime, rubricWeeks, fmtComp, fmtTeam, fmtArena, byCat, h2h, botRows, arenaCurve] = await Promise.all([
      prisma.$queryRawUnsafe<any[]>(
        `SELECT elo::int AS elo, "arenaElo"::int AS "arenaElo", "rapidElo"::int AS "rapidElo", "teamElo"::int AS "teamElo" FROM "User" WHERE id = $1`, userId),

      prisma.$queryRawUnsafe<any[]>(
        `SELECT "avgClaimScore"::float8 AS score, "avgAccuracy"::float8 AS accuracy, "avgRelevance"::float8 AS relevance,
                "avgEvidence"::float8 AS evidence, "avgLogic"::float8 AS logic, "avgImpact"::float8 AS impact,
                "claimsRated"::int AS rated
           FROM "User" WHERE id = $1`, userId),

      // Rubric over time. Scales match updateUserClaimStats so the chart reconciles
      // with the free lifetime card instead of contradicting it.
      prisma.$queryRawUnsafe<any[]>(
        `SELECT to_char(date_trunc('week', "createdAt"), 'YYYY-MM-DD') AS week,
                COUNT(*)::int AS n,
                ROUND(AVG("score")::numeric, 1)::float8 AS score,
                ROUND(AVG(CASE status WHEN 'SUPPORTED' THEN 10 WHEN 'CONTESTED' THEN 5 ELSE 0 END)::numeric, 2)::float8 AS accuracy,
                ROUND(AVG("relevance" * 10)::numeric, 2)::float8 AS relevance,
                ROUND(AVG("evidence")::numeric, 2)::float8 AS evidence,
                ROUND(AVG("logic")::numeric, 2)::float8 AS logic,
                ROUND(AVG("impact")::numeric, 2)::float8 AS impact
           FROM "Claim"
          WHERE "claimantId" = $1 AND status <> 'PENDING' AND "score" IS NOT NULL
          GROUP BY 1 ORDER BY 1`, userId),

      // Battle Grounds and Rapid are separate ladders and separate rows — the
      // existing match feed blends them, which makes both numbers meaningless.
      // Bracket matches are their own row: unranked, and a host stages them, so
      // they counted as Battle Grounds wins and losses they never were.
      prisma.$queryRawUnsafe<any[]>(
        `SELECT CASE WHEN "isRapid" IS TRUE THEN 'rapid'
                     WHEN "tournamentId" IS NOT NULL THEN 'tournament'
                     ELSE 'battle' END AS kind,
                COUNT(*)::int AS played,
                COUNT(*) FILTER (WHERE "winnerId" = $1)::int AS wins
           FROM "CompetitiveMatch"
          WHERE status = 'complete' AND ("challengerId" = $1 OR "challengedId" = $1)
          GROUP BY 1`, userId),

      prisma.$queryRawUnsafe<any[]>(
        `SELECT COUNT(*)::int AS played,
                COUNT(*) FILTER (WHERE (jsonb_exists("teamA"::jsonb, $1) AND "winningSide" = 'A')
                                    OR (jsonb_exists("teamB"::jsonb, $1) AND "winningSide" = 'B'))::int AS wins
           FROM "TeamMatch"
          WHERE status = 'complete' AND (jsonb_exists("teamA"::jsonb, $1) OR jsonb_exists("teamB"::jsonb, $1))`, userId),

      prisma.$queryRawUnsafe<any[]>(
        `SELECT ("ranked" IS TRUE) AS ranked, COUNT(*)::int AS played,
                COUNT(*) FILTER (WHERE winner = 'human')::int AS wins
           FROM "ArenaMatch" WHERE "userId" = $1 GROUP BY 1`, userId),

      // Category only covers Rapid and ranked Arena — the only two paths that
      // carry a proposition. Everything else is reported as uncategorised rather
      // than silently dropped.
      prisma.$queryRawUnsafe<any[]>(
        `SELECT "categoryId", SUM(played)::int AS played, SUM(wins)::int AS wins,
                SUM(from_rapid)::int AS "fromRapid", SUM(from_arena)::int AS "fromArena"
           FROM (
             SELECT "categoryId", COUNT(*) AS played,
                    COUNT(*) FILTER (WHERE "winnerId" = $1) AS wins,
                    COUNT(*) AS from_rapid, 0 AS from_arena
               FROM "CompetitiveMatch"
              WHERE status = 'complete' AND "isRapid" = TRUE AND "categoryId" IS NOT NULL
                AND ("challengerId" = $1 OR "challengedId" = $1)
              GROUP BY 1
             UNION ALL
             SELECT "categoryId", COUNT(*) AS played,
                    COUNT(*) FILTER (WHERE winner = 'human') AS wins,
                    0 AS from_rapid, COUNT(*) AS from_arena
               FROM "ArenaMatch"
              WHERE "userId" = $1 AND "ranked" = TRUE AND "categoryId" IS NOT NULL
              GROUP BY 1
           ) u GROUP BY 1 ORDER BY played DESC`, userId),

      // Battle Grounds only. A deleted account collapses to "Former member" with
      // the id withheld — nothing else in the app filters deletedAt, and a paid
      // surface must not re-identify someone who deleted their account.
      prisma.$queryRawUnsafe<any[]>(
        `SELECT opp AS "opponentId",
                COUNT(*)::int AS played,
                COUNT(*) FILTER (WHERE "winnerId" = $1)::int AS wins,
                MAX("completedAt") AS "lastPlayedAt"
           FROM (
             SELECT CASE WHEN "challengerId" = $1 THEN "challengedId" ELSE "challengerId" END AS opp,
                    "winnerId", "completedAt"
               FROM "CompetitiveMatch"
              WHERE status = 'complete' AND "isRapid" IS NOT TRUE AND "tournamentId" IS NULL
                AND ("challengerId" = $1 OR "challengedId" = $1)
           ) m GROUP BY opp ORDER BY played DESC, "lastPlayedAt" DESC LIMIT 15`, userId),

      prisma.$queryRawUnsafe<any[]>(
        `SELECT "botId", COUNT(*)::int AS played,
                COUNT(*) FILTER (WHERE winner = 'human')::int AS wins,
                COUNT(*) FILTER (WHERE "ranked" IS TRUE)::int AS ranked
           FROM "ArenaMatch" WHERE "userId" = $1 GROUP BY 1 ORDER BY played DESC`, userId),

      prisma.$queryRawUnsafe<any[]>(
        `SELECT "createdAt" AS at, "arenaEloAfter"::int AS elo,
                ("arenaEloAfter" - "arenaEloBefore")::int AS delta, "botId"
           FROM "ArenaMatch"
          WHERE "userId" = $1 AND "arenaEloAfter" IS NOT NULL
          ORDER BY "createdAt" ASC LIMIT 300`, userId),
    ]);

    // Rating curves, reconstructed from the before/after each match stores,
    // each point on the ladder that match actually moved:
    //   - Battle Grounds: ranked 1v1s, plus team matches from before team play
    //     had its own ladder (they moved this same "elo"; without them the
    //     curve jumped for no visible reason — this comment always said they
    //     were unioned in, and they never were).
    //   - Rapid: Rapid rounds.
    //   - Team: team matches since team play got its own ladder.
    // Bracket matches move no rating and stored a frozen snapshot, which drew
    // a point at the old rating on the Battle Grounds curve; they're left out.
    const compCurve = await prisma.$queryRawUnsafe<any[]>(
      `SELECT "completedAt" AS at, CASE WHEN "isRapid" IS TRUE THEN 'rapid' ELSE 'battle' END AS ladder,
              (CASE WHEN "challengerId" = $1 THEN "challengerEloAfter" ELSE "challengedEloAfter" END)::int AS elo,
              (CASE WHEN "challengerId" = $1 THEN "challengerEloAfter" - "challengerEloBefore"
                    ELSE "challengedEloAfter" - "challengedEloBefore" END)::int AS delta
         FROM "CompetitiveMatch"
        WHERE status = 'complete' AND "completedAt" IS NOT NULL AND "tournamentId" IS NULL
          AND ("challengerId" = $1 OR "challengedId" = $1)
          AND (CASE WHEN "challengerId" = $1 THEN "challengerEloAfter" ELSE "challengedEloAfter" END) IS NOT NULL
       UNION ALL
       SELECT "completedAt" AS at, CASE WHEN ladder = 'team' THEN 'team' ELSE 'battle' END AS ladder,
              ("eloAfter"::jsonb ->> $1)::int AS elo,
              (("eloAfter"::jsonb ->> $1)::int - ("eloBefore"::jsonb ->> $1)::int) AS delta
         FROM "TeamMatch"
        WHERE status = 'complete' AND "completedAt" IS NOT NULL
          AND "eloAfter" IS NOT NULL AND ("eloAfter"::jsonb ? $1) AND ("eloBefore"::jsonb ? $1)
        ORDER BY at ASC LIMIT 400`, userId);

    const u = ratingRows[0] ?? {};
    const rate = (wins: number, played: number) =>
      played >= ANALYTICS_MIN_RATE_N ? Math.round((wins / played) * 1000) / 10 : null;

    const compRapid = fmtComp.find(r => r.kind === "rapid") ?? { played: 0, wins: 0 };
    const compBattle = fmtComp.find(r => r.kind === "battle") ?? { played: 0, wins: 0 };
    const compTournament = fmtComp.find(r => r.kind === "tournament") ?? { played: 0, wins: 0 };
    const team = fmtTeam[0] ?? { played: 0, wins: 0 };
    const arenaRanked = fmtArena.find(r => r.ranked) ?? { played: 0, wins: 0 };
    const arenaPractice = fmtArena.find(r => !r.ranked) ?? { played: 0, wins: 0 };
    const fmt = (key: string, label: string, r: any) => ({
      format: key, label,
      played: r.played, wins: r.wins, losses: r.played - r.wins, winRate: rate(r.wins, r.played),
    });

    // Custom opponents are named by their author; the page showed their uuid.
    const customIds = botRows.map(b => b.botId).filter((id: string) => !isBuiltinBot(id));
    const customBotNames = new Map<string, string>(customIds.length
      ? (await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
          `SELECT id, name FROM "CustomBot" WHERE id = ANY($1::text[])`, customIds)).map(r => [r.id, r.name])
      : []);

    // Opponent names resolved in one pass; deleted accounts are withheld.
    const oppIds = h2h.map(r => r.opponentId).filter(Boolean);
    const oppRows = oppIds.length
      ? await prisma.$queryRawUnsafe<any[]>(
          `SELECT id, username, "deletedAt" FROM "User" WHERE id = ANY($1::text[])`, oppIds)
      : [];
    const oppById = new Map(oppRows.map(o => [o.id, o]));

    const payload = {
      minRateN: ANALYTICS_MIN_RATE_N,
      ratings: {
        battle: { current: Number(u.elo ?? 1200), points: compCurve.filter(p => p.ladder === "battle") },
        rapid: { current: Number(u.rapidElo ?? 1200), points: compCurve.filter(p => p.ladder === "rapid") },
        team: { current: Number(u.teamElo ?? 1200), points: compCurve.filter(p => p.ladder === "team") },
        arena: {
          current: Number(u.arenaElo ?? 1200),
          startedAt: arenaCurve[0]?.at ?? null,
          points: arenaCurve,
        },
      },
      rubric: {
        lifetime: rubricLifetime[0] ?? null,
        weeks: rubricWeeks,
        weeksWithData: rubricWeeks.length,
        ratedTotal: rubricWeeks.reduce((s, w) => s + Number(w.n ?? 0), 0),
      },
      formats: [
        fmt("battle", "Battle Grounds", compBattle),
        fmt("rapid", "Rapid Fire", compRapid),
        fmt("tournament", "Tournaments", compTournament),
        fmt("team", "Team", team),
        fmt("arena_ranked", "Training Grounds (ranked)", arenaRanked),
        fmt("arena_practice", "Training Grounds (practice)", arenaPractice),
      ],
      byCategory: byCat.map(c => ({
        categoryId: c.categoryId, label: categoryLabel(c.categoryId),
        played: c.played, wins: c.wins, winRate: rate(c.wins, c.played),
        fromRapid: c.fromRapid, fromArena: c.fromArena,
      })),
      uncategorised: {
        played: compBattle.played + compTournament.played + team.played + arenaPractice.played,
      },
      headToHead: h2h.map(r => {
        const o = oppById.get(r.opponentId);
        const gone = !o || o.deletedAt;
        return {
          opponentId: gone ? null : r.opponentId,
          opponentName: gone ? "Former member" : o.username,
          played: r.played, wins: r.wins, losses: r.played - r.wins,
          lastPlayedAt: r.lastPlayedAt,
        };
      }),
      bots: botRows.map(b => ({
        // A custom opponent's name, not its id; built-ins are named client-side.
        botId: b.botId, name: customBotNames.get(b.botId) ?? b.botId, played: b.played,
        wins: b.wins, losses: b.played - b.wins, ranked: b.ranked,
      })),
    };

    try { await redis.set(cacheKey, JSON.stringify(payload), { EX: 120 }); } catch { /* redis down */ }
    res.json(payload);
  } catch (e) {
    console.error("[GET /api/analytics/me]", e);
    res.status(500).json({ error: "Couldn't load your analytics." });
  }
});

// ─── Custom AI opponents (Grounds Pro) ───────────────────────────────────────
// Authoring a sparring partner is the Pro feature. PLAYING one from the community
// library is free and just spends an ordinary Arena match, so the library keeps
// its network effect and doubles as the funnel toward the authoring tool.
//
// Custom matches are always unranked (enforced in POST /api/bot-rooms), so none
// of this can touch arena ELO.

const CUSTOM_BOT_LIMIT = 12;   // per owner; keeps one account from filling the library

function cleanBotName(v: unknown): string {
  // All control characters collapse to spaces: a name is interpolated into the
  // bot's system prompt and into its username, so it must not carry newlines
  // that could fake a new instruction line or break the transcript.
  return String(v ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CUSTOM_NAME_MAX);
}
function cleanPersona(v: unknown): string {
  // Newlines are legitimate here (people write multi-line descriptions), so only
  // the other control characters go. The persona is fenced as DATA in the prompt
  // rather than filtered for intent — see CUSTOM_BOT_FRAMING.
  return String(v ?? "")
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, CUSTOM_PERSONA_MAX);
}

// The User row a custom bot posts as. The username carries a random suffix and is
// verified free before use: usernames have no validation at registration, so a
// bare persona name could collide with — and then post as — a real account.
async function createBotUser(displayName: string): Promise<string | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const suffix = randomUUID().slice(0, 6);
    const username = `${displayName} #${suffix}`;
    try {
      const existing = await prisma.user.findUnique({ where: { username }, select: { id: true } });
      if (existing) continue;
      const created = await prisma.user.create({
        data: { username, email: `custombot.${suffix}.${Date.now()}@veritas.internal`, password: "__bot__" },
        select: { id: true },
      });
      // Keeps the opponent off every public ranking. The boot-time backfill
      // catches older rows; this is so a bot minted today never appears at all.
      await prisma.$executeRawUnsafe(`UPDATE "User" SET "isBot" = true WHERE id = $1`, created.id).catch(() => {});
      return created.id;
    } catch { /* collision or transient — try another suffix */ }
  }
  return null;
}

// Your own opponents.
app.get("/api/custom-bots", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, name, persona, tier, "isPublic", hidden, uses, "createdAt"
         FROM "CustomBot" WHERE "ownerId" = $1 ORDER BY "createdAt" DESC`, userId);
    res.json({ bots: rows, limit: CUSTOM_BOT_LIMIT });
  } catch (e) {
    console.error("[GET /api/custom-bots]", e);
    res.status(500).json({ error: "Couldn't load your opponents." });
  }
});

// The community library — public, not taken down, most-used first.
app.get("/api/custom-bots/library", heavyReadLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT b.id, b.name, b.persona, b.tier, b.uses::int AS uses, b."createdAt",
              u.username AS "authorName", (b."ownerId" = $1) AS mine
         FROM "CustomBot" b
         LEFT JOIN "User" u ON u.id = b."ownerId"
        WHERE b."isPublic" = true AND b.hidden = false
        ORDER BY b.uses DESC, b."createdAt" DESC
        LIMIT 60`, userId);
    res.json({ bots: rows });
  } catch (e) {
    console.error("[GET /api/custom-bots/library]", e);
    res.status(500).json({ error: "Couldn't load the library." });
  }
});

// Create — Pro-gated (this is the feature that's sold).
app.post("/api/custom-bots", createLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    if (!(await userIsPro(userId))) {
      return res.status(402).json({ error: "Creating your own opponents is a Grounds Pro feature.", code: "pro_only" });
    }
    const name = cleanBotName(req.body?.name);
    const persona = cleanPersona(req.body?.persona);
    const tier = Math.min(5, Math.max(1, Number(req.body?.tier) || 3));
    const isPublic = req.body?.isPublic === true;
    if (name.length < 2) return res.status(400).json({ error: "Give your opponent a name." });
    if (persona.length < 20) {
      return res.status(400).json({ error: "Describe the opponent in a bit more detail — at least 20 characters." });
    }

    const countRows = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS n FROM "CustomBot" WHERE "ownerId" = $1`, userId);
    if ((countRows[0]?.n ?? 0) >= CUSTOM_BOT_LIMIT) {
      return res.status(409).json({ error: `You can keep up to ${CUSTOM_BOT_LIMIT} custom opponents. Delete one to make room.` });
    }

    const botUserId = await createBotUser(name);
    if (!botUserId) return res.status(500).json({ error: "Couldn't create the opponent. Try again." });

    const rows = await prisma.$queryRawUnsafe(
      `INSERT INTO "CustomBot" ("ownerId","name","persona","tier","botUserId","isPublic")
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id, name, persona, tier, "isPublic", hidden, uses, "createdAt"`,
      userId, name, persona, tier, botUserId, isPublic);
    res.json({ bot: (rows as any[])[0] });
  } catch (e) {
    console.error("[POST /api/custom-bots]", e);
    res.status(500).json({ error: "Couldn't create the opponent." });
  }
});

// Edit / publish / unpublish — owner only. `hidden` is admin-only and not settable here.
app.patch("/api/custom-bots/:id", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    const owned = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM "CustomBot" WHERE id = $1 AND "ownerId" = $2 LIMIT 1`, req.params.id, userId);
    if (!owned[0]) return res.status(404).json({ error: "Opponent not found." });

    const sets: string[] = [];
    const args: unknown[] = [req.params.id];
    if (req.body?.name !== undefined) {
      const name = cleanBotName(req.body.name);
      if (name.length < 2) return res.status(400).json({ error: "Give your opponent a name." });
      args.push(name); sets.push(`"name" = $${args.length}`);
    }
    if (req.body?.persona !== undefined) {
      const persona = cleanPersona(req.body.persona);
      if (persona.length < 20) return res.status(400).json({ error: "Describe the opponent in a bit more detail." });
      args.push(persona); sets.push(`"persona" = $${args.length}`);
    }
    if (req.body?.tier !== undefined) {
      args.push(Math.min(5, Math.max(1, Number(req.body.tier) || 3))); sets.push(`"tier" = $${args.length}`);
    }
    if (req.body?.isPublic !== undefined) {
      args.push(req.body.isPublic === true); sets.push(`"isPublic" = $${args.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: "Nothing to update." });

    const rows = await prisma.$queryRawUnsafe(
      `UPDATE "CustomBot" SET ${sets.join(", ")}, "updatedAt" = NOW() WHERE id = $1
       RETURNING id, name, persona, tier, "isPublic", hidden, uses, "createdAt"`, ...args);
    res.json({ bot: (rows as any[])[0] });
  } catch (e) {
    console.error("[PATCH /api/custom-bots]", e);
    res.status(500).json({ error: "Couldn't update the opponent." });
  }
});

app.delete("/api/custom-bots/:id", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    // The bot's User row is deliberately left behind: its past messages reference
    // it, and deleting it would orphan the transcripts of anyone who played it.
    const n = await prisma.$executeRawUnsafe(
      `DELETE FROM "CustomBot" WHERE id = $1 AND "ownerId" = $2`, req.params.id, userId);
    if (!n) return res.status(404).json({ error: "Opponent not found." });
    res.json({ ok: true });
  } catch (e) {
    console.error("[DELETE /api/custom-bots]", e);
    res.status(500).json({ error: "Couldn't delete the opponent." });
  }
});

// Distinct reporters needed before a persona is pulled from the library
// automatically. Deliberately low: hiding is reversible and only affects the
// PUBLIC listing (the author keeps their bot and can still play it), so the cost
// of a wrong auto-hide is small next to leaving flagged content in front of
// strangers while it waits on a human.
const AUTO_HIDE_REPORTS = 3;

// Report a published persona. Any authenticated user, once per persona.
app.post("/api/custom-bots/:id/report", createLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    const rows = await prisma.$queryRawUnsafe<{ id: string; ownerId: string; isPublic: boolean }[]>(
      `SELECT id, "ownerId", "isPublic" FROM "CustomBot" WHERE id = $1 LIMIT 1`, req.params.id);
    const bot = rows[0];
    if (!bot) return res.status(404).json({ error: "Opponent not found." });
    // Nothing to report on something that was never published to anyone.
    if (!bot.isPublic) return res.status(400).json({ error: "That opponent isn't in the library." });
    if (bot.ownerId === userId) return res.status(400).json({ error: "You can't report your own opponent." });

    const reason = String(req.body?.reason ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 300);
    await prisma.$executeRawUnsafe(
      `INSERT INTO "CustomBotReport" ("botId","reporterId","reason") VALUES ($1,$2,$3)
       ON CONFLICT ("botId","reporterId") DO UPDATE SET "reason" = EXCLUDED."reason"`,
      req.params.id, userId, reason);

    const cnt = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS n FROM "CustomBotReport" WHERE "botId" = $1`, req.params.id);
    const reports = cnt[0]?.n ?? 0;
    let autoHidden = false;
    if (reports >= AUTO_HIDE_REPORTS) {
      await prisma.$executeRawUnsafe(`UPDATE "CustomBot" SET hidden = true, "updatedAt" = NOW() WHERE id = $1`, req.params.id);
      autoHidden = true;
    }
    res.json({ ok: true, reports, autoHidden });
  } catch (e) {
    console.error("[POST /api/custom-bots/report]", e);
    res.status(500).json({ error: "Couldn't submit the report." });
  }
});

// How often the two judges agree. This is the number the switch is made on:
// flip RANKED_JUDGE to "rubric" once agreement is high enough, and look at the
// disagreements first — a rubric that disagrees with the model mostly on
// razor-thin margins is fine, one that disagrees on blowouts is not.
app.get("/api/admin/judge-shadow", async (req, res) => {
  const userId = actorId(req);
  if (!(await isAdmin(userId))) return res.status(403).json({ error: "Admins only" });
  try {
    const [summary, recent] = await Promise.all([
      prisma.$queryRawUnsafe<any[]>(
        `SELECT COUNT(*)::int                                             AS judged,
                COUNT(*) FILTER (WHERE "agreed" IS TRUE)::int             AS agreed,
                COUNT(*) FILTER (WHERE "agreed" IS FALSE)::int            AS disagreed,
                COUNT(*) FILTER (WHERE "rubricWinnerId" IS NULL)::int     AS "rubricUndecided",
                ROUND(AVG(ABS("scoreA" - "scoreB"))::numeric, 2)::float8  AS "avgMargin",
                ROUND(AVG(ABS("scoreA" - "scoreB")) FILTER (WHERE "agreed" IS FALSE)::numeric, 2)::float8
                                                                          AS "avgMarginWhenDisagreeing"
           FROM "JudgeShadow"`),
      prisma.$queryRawUnsafe<any[]>(
        `SELECT "roomName","liveWinnerId","rubricWinnerId","agreed","scoreA","scoreB","claimsA","claimsB","mode","at"
           FROM "JudgeShadow" ORDER BY "at" DESC LIMIT 50`),
    ]);
    const s = summary[0] ?? {};
    const decided = (s.agreed ?? 0) + (s.disagreed ?? 0);
    res.json({
      mode: RANKED_JUDGE,
      ...s,
      agreementRate: decided > 0 ? Math.round(((s.agreed ?? 0) / decided) * 100) : null,
      recent,
    });
  } catch (e) {
    console.error("[GET /api/admin/judge-shadow]", e);
    res.status(500).json({ error: "Couldn't read the shadow log." });
  }
});

// Admin review queue — reported first, then everything published.
app.get("/api/admin/custom-bots", async (req, res) => {
  const userId = actorId(req);
  if (!(await isAdmin(userId))) return res.status(403).json({ error: "Admins only" });
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT b.id, b.name, b.persona, b.tier, b."isPublic", b.hidden, b.uses::int AS uses, b."createdAt",
              u.username AS "authorName",
              COALESCE(r.n, 0)::int AS reports,
              r.reasons
         FROM "CustomBot" b
         LEFT JOIN "User" u ON u.id = b."ownerId"
         LEFT JOIN (
           SELECT "botId", COUNT(*)::int AS n,
                  array_remove(array_agg(NULLIF("reason", '') ORDER BY "createdAt" DESC), NULL) AS reasons
             FROM "CustomBotReport" GROUP BY "botId"
         ) r ON r."botId" = b.id
        WHERE b."isPublic" = true OR COALESCE(r.n, 0) > 0
        ORDER BY COALESCE(r.n, 0) DESC, b."createdAt" DESC
        LIMIT 200`);
    res.json({ bots: rows, autoHideAt: AUTO_HIDE_REPORTS });
  } catch (e) {
    console.error("[GET /api/admin/custom-bots]", e);
    res.status(500).json({ error: "Couldn't load the review queue." });
  }
});

// Admin takedown for a published persona. Outranks the owner's isPublic, so an
// author can't re-publish something that's been pulled.
app.post("/api/admin/custom-bots/:id/hide", async (req, res) => {
  const userId = actorId(req);
  if (!(await isAdmin(userId))) return res.status(403).json({ error: "Admins only" });
  try {
    const hidden = req.body?.hidden !== false;
    await prisma.$executeRawUnsafe(
      `UPDATE "CustomBot" SET hidden = $2, "updatedAt" = NOW() WHERE id = $1`, req.params.id, hidden);
    // Un-hiding clears the reports that triggered it, otherwise the next single
    // report re-trips the threshold and undoes the admin's decision immediately.
    if (!hidden) await prisma.$executeRawUnsafe(`DELETE FROM "CustomBotReport" WHERE "botId" = $1`, req.params.id);
    res.json({ ok: true, hidden });
  } catch (e) {
    console.error("[POST /api/admin/custom-bots/hide]", e);
    res.status(500).json({ error: "Couldn't update the opponent." });
  }
});

// How much of the free daily Arena allowance is left, so the UI can say so
// BEFORE a match is burned rather than only after the 402. Read-only: this
// uses GET, never INCR — reserving a slot is POST /api/bot-rooms' job alone.
//
// Redis is the source of truth for the counter and it fails OPEN at the gate
// (a down Redis lets matches through), so when we can't read it we report
// `known: false` and the client shows nothing rather than inventing a number.
app.get("/api/arena/usage", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    if (await userIsPro(userId)) {
      return res.json({ isPro: true, known: true, limit: null, used: 0, remaining: null });
    }
    let used = 0, known = true;
    try {
      const raw = await redis.get(arenaUsageKey(userId));
      const n = raw == null ? 0 : parseInt(raw, 10);
      used = Number.isFinite(n) && n > 0 ? n : 0;
    } catch { known = false; }
    res.json({
      isPro: false, known,
      limit: FREE_ARENA_DAILY,
      used: Math.min(used, FREE_ARENA_DAILY),
      remaining: Math.max(0, FREE_ARENA_DAILY - used),
    });
  } catch (e) {
    console.error("[GET /api/arena/usage]", e);
    res.status(500).json({ error: "Couldn't read your Arena usage." });
  }
});

app.post("/api/bot-rooms", createLimiter, async (req, res) => {
  const userId = actorId(req)!;
  const { botId, winCondition = { type: "exchanges", limit: 10 } } = req.body as {
    botId: string; winCondition?: { topic?: string; propositionId?: string; [k: string]: unknown };
  };
  if (!botId) return res.status(400).json({ error: "botId required" });

  let arenaReserved = false;
  let customBot: { id: string; ownerId: string; isPublic: boolean; hidden: boolean } | null = null;
  try {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // A bot id is either one of the curated roster or a custom opponent the caller
    // is allowed to use: their own, or one published to the library and not taken
    // down. Anything else is rejected before a room exists — this is the gate that
    // stops a guessed id from running someone's private persona.
    if (!isBuiltinBot(botId)) {
      const rows = await prisma.$queryRawUnsafe<{ id: string; ownerId: string; isPublic: boolean; hidden: boolean }[]>(
        `SELECT id, "ownerId", "isPublic", hidden FROM "CustomBot" WHERE id = $1 LIMIT 1`, botId);
      const cb = rows[0];
      if (!cb) return res.status(400).json({ error: "Unknown bot" });
      const mine = cb.ownerId === userId;
      if (!mine && (!cb.isPublic || cb.hidden)) return res.status(403).json({ error: "That opponent isn't available." });
      customBot = cb;
    }

    // Free-tier Arena cap — 5 matches/day; Pro is unlimited. Reserve a slot ATOMICALLY
    // (INCR + gate on the returned count) before creating the room, so concurrent starts
    // can't race past the check; rolled back in the catch if creation fails.
    const pro = await userIsPro(userId);
    if (!pro) {
      const n = await reserveArenaSlot(userId);
      if (n > FREE_ARENA_DAILY) {
        await releaseArenaSlot(userId);
        return res.status(402).json({
          error: `You've used all ${FREE_ARENA_DAILY} free Arena matches today. Upgrade to Grounds Pro for unlimited practice.`,
          code: "arena_limit", limit: FREE_ARENA_DAILY,
        });
      }
      arenaReserved = true;
    }

    // Ranked iff the debate is on a vetted, two-sided LIVE claim — either chosen
    // by id, or a free-text topic that exactly matches one. Curated claims are
    // balanced by construction, so no side is a free win; anything else is
    // unranked practice that earns no ELO. This is the anti-farm gate: you can no
    // longer deal a bot an indefensible custom stance and bank a ranked win. The
    // server is the authority — the client's flag is never trusted.
    // Only the fields a bot match uses, within the ranges the setup screen
    // offers. The raw body used to be stored as the match config: a proposition
    // threshold of 1 ended the match on the first scored message, and anything
    // else in the body (ranked, customBotId…) rode along until overwritten.
    const rawWc: any = winCondition && typeof winCondition === "object" ? winCondition : {};
    const parsedWc = parseWinCondition(JSON.stringify(rawWc));
    const wc: any = parsedWc.type === "proposition"
      ? { type: "proposition", threshold: Math.min(90, Math.max(60, parsedWc.threshold ?? 70)) }
      : parsedWc.type === "time"
        ? { type: "time", minutes: Math.min(30, Math.max(3, parsedWc.minutes ?? 5)) }
        : { type: "exchanges", limit: Math.min(30, Math.max(3, parsedWc.limit ?? 10)) };
    if (typeof rawWc.topic === "string" && rawWc.topic.trim()) wc.topic = rawWc.topic.trim().slice(0, 300);
    if (rawWc.stance === "affirmative" || rawWc.stance === "negative") wc.stance = rawWc.stance;
    if (rawWc.botFirst === true) wc.botFirst = true;
    if (typeof rawWc.propositionId === "string" && rawWc.propositionId) wc.propositionId = rawWc.propositionId;
    let liveClaim: { id: string; text: string } | null = null;
    if (typeof wc.propositionId === "string" && wc.propositionId) {
      const rows = await prisma.$queryRawUnsafe<{ id: string; text: string }[]>(
        `SELECT id, text FROM "Proposition" WHERE id = $1 AND status = 'live' LIMIT 1`, wc.propositionId,
      );
      if (rows[0]) liveClaim = rows[0];
    }
    if (!liveClaim && typeof wc.topic === "string" && wc.topic.trim()) {
      const rows = await prisma.$queryRawUnsafe<{ id: string; text: string }[]>(
        `SELECT id, text FROM "Proposition" WHERE status = 'live' AND lower(text) = lower($1) LIMIT 1`, wc.topic.trim(),
      );
      if (rows[0]) liveClaim = rows[0];
    }
    // Custom opponents are NEVER ranked, whatever the claim. Their difficulty tier
    // is self-assigned and their persona is user-written, so a ranked custom match
    // would be an ELO faucet: pick tier 5, describe a pushover, bank the rating.
    wc.ranked = !!liveClaim && !customBot;
    if (liveClaim) { wc.topic = liveClaim.text; wc.propositionId = liveClaim.id; }
    else { delete wc.propositionId; }
    if (customBot) wc.customBotId = botId;

    // The bot id used to be recoverable by parsing this name (split on "-"), so a
    // custom uuid segment would be truncated to its first block. Custom rooms use a
    // fixed "custom" segment instead and the authoritative id lives in Room.botId,
    // which every read path already prefers.
    const shortId = Date.now().toString(36).slice(-5);
    const nameSegment = customBot ? "custom" : botId;
    const name = `arena-${nameSegment}-${userId.slice(-5)}-${shortId}`;

    const room = await prisma.room.create({
      data: { name, isPrivate: false, creatorId: userId },
    } as any);

    await prisma.$executeRawUnsafe(
      `UPDATE "Room" SET "isBotRoom" = true, "botId" = $1, "matchConfig" = $2 WHERE "id" = $3`,
      botId, JSON.stringify(wc), room.id,
    );

    await prisma.roomMember.create({ data: { userId, roomId: room.id } } as any);

    // Library popularity counts other people's matches only — replaying your own
    // creation shouldn't climb the rankings. Best-effort: a failed counter must
    // never fail the match that's already been created.
    if (customBot && customBot.ownerId !== userId) {
      prisma.$executeRawUnsafe(`UPDATE "CustomBot" SET uses = uses + 1 WHERE id = $1`, botId)
        .catch(() => { /* non-critical */ });
    }

    res.json({ name, id: room.id });
  } catch (e) {
    if (arenaReserved) await releaseArenaSlot(userId);   // roll back the reserved free-tier slot
    console.error("[bot-rooms]", e);
    res.status(500).json({ error: "Failed to create bot room" });
  }
});

// POST /api/bot-kick — trigger bot's opening message when botFirst is set
app.post("/api/bot-kick", aiRouteLimiter, async (req, res) => {
  const userId = actorId(req);
  const { roomName } = req.body as { roomName: string };
  if (!roomName) { res.status(400).json({ error: "roomName required" }); return; }
  try {
    const roomRows = await prisma.$queryRawUnsafe<{ id: string; botId: string | null; matchConfig: string | null; creatorId: string | null }[]>(
      `SELECT id, "botId", "matchConfig", "creatorId" FROM "Room" WHERE name = $1 LIMIT 1`, roomName,
    );
    if (!roomRows[0]) { res.status(404).json({ error: "Room not found" }); return; }
    const { id: roomDbId, botId, matchConfig, creatorId } = roomRows[0];
    // Firing a bot's opening spends a paid LLM call, so restrict it to the room's
    // owner. Arena/bot rooms are single-participant (creator === the human), so an
    // outsider can no longer drive bot activity/cost in a room they're not in.
    if (creatorId && creatorId !== userId) { res.status(403).json({ error: "Unauthorized" }); return; }

    // Idempotent: only send opening if no messages exist yet
    const msgCount = await prisma.message.count({ where: { roomId: roomDbId } });
    if (msgCount > 0) { res.json({ ok: true, skipped: true }); return; }

    const cfg = matchConfig ? JSON.parse(matchConfig) : {};
    if (!cfg.botFirst) { res.json({ ok: true, skipped: true }); return; }

    const resolvedBotId = botId ?? roomName.replace("arena-", "").split("-")[0];
    // Get the room's first channel so the message lands in the right channel
    const firstChannel = await prisma.channel.findFirst({ where: { roomId: roomDbId }, orderBy: { createdAt: "asc" } });
    // Fire-and-forget; client will receive bot message via socket
    respondAsBot(roomDbId, roomName, resolvedBotId, "", firstChannel?.id ?? null, io, prisma, true);
    res.json({ ok: true });
  } catch (e) {
    console.error("[bot-kick]", e);
    res.status(500).json({ error: "Failed" });
  }
});

app.post("/api/rooms", createLimiter, async (req, res) => {
  const name = req.body?.name?.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
  // The owner is whoever is signed in — never a client-supplied id. Trusting
  // req.body.creatorId let a caller mint a room owned by (and auto-joining) an
  // arbitrary victim, and every later ownership check keys off this field.
  const creatorId = actorId(req);
  const description = req.body?.description?.trim().slice(0, 200) || null;
  const proposition = req.body?.proposition?.trim().slice(0, 300) || null;
  const isPrivate: boolean = req.body?.isPrivate === true;
  const rawPassword: string | undefined = req.body?.password;
  const maxMembers: number | null = req.body?.maxMembers ? parseInt(req.body.maxMembers) : null;
  const aiPersona: string | null = req.body?.aiPersona?.trim().slice(0, 500) || null;
  const isOpinionated: boolean = req.body?.isOpinionated === true;
  const stanceCooldown: number = req.body?.stanceCooldown ? Math.max(0, Math.round(parseInt(req.body.stanceCooldown))) : 0;
  const rawStances: string[] | undefined = Array.isArray(req.body?.stances) ? req.body.stances : undefined;
  const isFishbowl: boolean = req.body?.isFishbowl === true;
  const fishbowlSeats: number | null = req.body?.fishbowlSeats ? Math.min(20, Math.max(2, parseInt(req.body.fishbowlSeats))) : null;

  if (!name) return res.status(400).json({ error: "Invalid room name" });
  if (!creatorId) return res.status(401).json({ error: "Authentication required" });
  if (containsSlur(name)) return res.status(400).json({ error: "Room name contains prohibited language." });
  // These prefixes are how the server tells a match, a bot room, a trending room
  // or a DM apart. A group room named "comp-q…" would be treated as a Rapid
  // round everywhere — hidden from browse, AI off, moderation off. And trn-…
  // names are a tournament's future bracket rooms (public ids, predictable
  // slots): squatting one made the bracket's next match fail to create.
  if (/^(comp-|trn-|arena-|tr-|dm-)/.test(name)) return res.status(400).json({ error: "That room name is reserved." });
  if (isPrivate && !rawPassword) return res.status(400).json({ error: "Private rooms require a password." });
  if (maxMembers !== null && (maxMembers < 2 || maxMembers > 500)) return res.status(400).json({ error: "Max members must be between 2 and 500." });
  if (isFishbowl && (!fishbowlSeats || fishbowlSeats < 2 || fishbowlSeats > 20)) return res.status(400).json({ error: "Fishbowl rooms need 2–20 seats." });

  try {
    const existing = await prisma.room.findUnique({ where: { name } });
    if (existing) return res.status(409).json({ error: "Room already exists" });
    const password = isPrivate && rawPassword ? await bcrypt.hash(rawPassword, 10) : null;
    const room = await prisma.room.create({
      data: { name, description, proposition, creatorId: creatorId ?? null, isPrivate, password, maxMembers, aiPersona, isOpinionated, isFishbowl, fishbowlSeats },
    } as any);
    if (stanceCooldown > 0) {
      try { await prisma.$executeRawUnsafe(`UPDATE "Room" SET "stanceCooldown" = $1 WHERE "id" = $2`, stanceCooldown, room.id); } catch { /* ignore */ }
    }
    if (rawStances && rawStances.length > 0) {
      const cleanStances = rawStances.map((s: string) => s.trim()).filter(Boolean).slice(0, 6);
      if (cleanStances.length > 0) {
        await prisma.$executeRawUnsafe(`UPDATE "Room" SET "stances" = $1 WHERE "id" = $2`, JSON.stringify(cleanStances), room.id);
      }
    }
    // Auto-create default "general" channel for every new room
    const generalChannel = await prisma.channel.create({ data: { name: "general", roomId: room.id, order: 0 } });
    // Auto-create spectator-chat channel for fishbowl rooms
    if (isFishbowl) {
      await (prisma as any).channel.create({ data: { name: "spectator-chat", roomId: room.id, order: 999, isSidebar: true, isSpectatorChat: true } });
    }
    // Auto-create structured debate vote for public rooms
    if (!isPrivate) {
      await (prisma as any).poll.create({
        data: { roomId: room.id, channelId: generalChannel.id, question: "Should this debate be structured?", options: ["Structured", "Open"], createdBy: creatorId ?? "system" },
      });
    }
    // Auto-join the creator as a PARTICIPANT
    if (creatorId) {
      await prisma.roomMember.create({ data: { userId: creatorId, roomId: room.id } } as any);
    }
    res.json({ ...room, password: undefined });
  } catch {
    res.status(500).json({ error: "Failed to create room" });
  }
});

// GET /api/rooms/:name/claims — all evaluated claims with rubric scores
app.get("/api/rooms/:name/claims", async (req, res) => {
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    // Same access rule as the room's messages — this returns what people argued
    // and how it scored, which is room content. It had no check of any kind, and
    // this route is about to get a button pointed at it.
    {
      const uid = actorId(req);
      const allowed = (room as any).isDM
        ? (room as any).participant1Id === uid || (room as any).participant2Id === uid
        : !room.isPrivate || await restUserInRoom(uid, room);
      if (!allowed) return res.status(403).json({ error: "You don't have access to this room." });
    }
    const claims = await prisma.$queryRawUnsafe<any[]>(
      `SELECT c.id, c."messageId", c."claimantId", c.text, c.status,
              c.verdict AS reasoning, c.relevance, c.evidence, c.logic, c.impact, c.score,
              c."createdAt", c."channelId", u.username AS "claimantName",
              (SELECT COUNT(*)::int FROM "ClaimChallenge" cc WHERE cc."claimId" = c.id) AS "challengeCount"
       FROM "Claim" c
       LEFT JOIN "User" u ON u.id = c."claimantId"
       WHERE c."roomId" = $1 AND c.status != 'PENDING'
       ORDER BY COALESCE(c.score, 0) DESC, c."createdAt" DESC
       LIMIT 200`,
      room.id,
    );
    res.json(claims.map(r => ({
      ...r,
      relevance: r.relevance !== null ? Number(r.relevance) : null,
      evidence:  r.evidence  !== null ? Number(r.evidence)  : null,
      logic:     r.logic     !== null ? Number(r.logic)     : null,
      impact:    r.impact    !== null ? Number(r.impact)    : null,
      score:     r.score     !== null ? Number(r.score)     : null,
    })));
  } catch (e) {
    console.error("[claims]", e);
    res.status(500).json({ error: "Failed to fetch claims" });
  }
});

// GET /api/rooms/:name/channels — sections + channels tree
// GET /api/channels/:id/messages — channel history for initial load
app.get("/api/channels/:id/messages", async (req, res) => {
  try {
    // Authenticated is not authorised. This returned any channel's last 50
    // messages to any signed-in caller who knew a channel id — and ids are not
    // secret: /api/rooms/:name/channels hands them out, and room names are
    // listable. Chained, that read private rooms straight out over REST, which
    // the socket-side fix does not cover because this path never touches a socket.
    const ch = await (prisma as any).channel.findUnique({
      where: { id: req.params.id }, select: { roomId: true },
    });
    if (!ch) return res.status(404).json({ error: "Channel not found" });
    const room = await prisma.room.findUnique({
      where: { id: ch.roomId },
      select: { id: true, creatorId: true, isPrivate: true, isDM: true, participant1Id: true, participant2Id: true },
    });
    if (!room) return res.status(404).json({ error: "Channel not found" });
    const userId = actorId(req);
    const allowed = room.isDM
      ? room.participant1Id === userId || room.participant2Id === userId
      : !room.isPrivate || await restUserInRoom(userId, room);
    if (!allowed) return res.status(403).json({ error: "You don't have access to this room." });

    const messages = await prisma.message.findMany({
      where: { channelId: req.params.id },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { user: true },
    });
    messages.reverse();
    res.json(await loadWithReactions(messages));
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/rooms/:name/channels", async (req, res) => {
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    // The other half of the same hole: this handed out a private room's channel
    // ids — and its roomMeta — to anyone who knew the room name, which is the
    // step that made the channel-messages read practical rather than theoretical.
    {
      const userId = actorId(req);
      const allowed = (room as any).isDM
        ? (room as any).participant1Id === userId || (room as any).participant2Id === userId
        : !room.isPrivate || await restUserInRoom(userId, room);
      if (!allowed) return res.status(403).json({ error: "You don't have access to this room." });
    }
    const [sections, channels, sidebarChannelList] = await Promise.all([
      prisma.section.findMany({ where: { roomId: room.id }, orderBy: { order: "asc" } }),
      (prisma as any).channel.findMany({ where: { roomId: room.id, isSidebar: false }, orderBy: { order: "asc" } }),
      (prisma as any).channel.findMany({ where: { roomId: room.id, isSidebar: true } }),
    ]);
    let stances: string[] = [];
    let stanceCooldown = 0;
    let matchConfig: string | null = null;
    let isBotRoom = false;
    let botId: string | null = null;
    try {
      const stRow = await prisma.$queryRawUnsafe<{
        stances: string | null; stanceCooldown: number | null;
        matchConfig: string | null; isBotRoom: boolean; botId: string | null;
      }[]>(
        `SELECT "stances", "stanceCooldown", "matchConfig", "isBotRoom", "botId" FROM "Room" WHERE "id" = $1`, room.id
      );
      if (stRow[0]?.stances) stances = JSON.parse(stRow[0].stances);
      if (stRow[0]?.stanceCooldown) stanceCooldown = stRow[0].stanceCooldown;
      matchConfig = stRow[0]?.matchConfig ?? null;
      isBotRoom = stRow[0]?.isBotRoom ?? false;
      botId = stRow[0]?.botId ?? null;
    } catch { /* columns may not exist yet */ }
    const { password: _pw, ...roomMeta } = room as any;
    res.json({ sections, channels, sidebarChannels: sidebarChannelList, roomMeta: { ...roomMeta, stances, stanceCooldown, matchConfig, isBotRoom, botId } });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/rooms/:name/sections
app.post("/api/rooms/:name/sections", async (req, res) => {
  const userId = actorId(req)!;
  const { name: sectionName } = req.body as {name: string };
  if (!userId || !sectionName?.trim()) return res.status(400).json({ error: "userId and name required" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    // A match room's recorded creator is a party to it, not its owner.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !requestingUser?.isAdmin) return res.status(403).json({ error: "Unauthorized" });
    const count = await prisma.section.count({ where: { roomId: room.id } });
    const section = await prisma.section.create({ data: { name: sectionName.trim().slice(0, 50), roomId: room.id, order: count } });
    io.to(req.params.name).emit("channelsUpdated");
    res.json(section);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/rooms/:name/sections/:id
app.patch("/api/rooms/:name/sections/:id", async (req, res) => {
  const userId = actorId(req)!;
  const { name: newName } = req.body as {name: string };
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    // A match room's recorded creator is a party to it, not its owner.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !requestingUser?.isAdmin) return res.status(403).json({ error: "Unauthorized" });
    // The section has to be THIS room's. Ownership was checked on :name and the
    // write went to a bare :id — own any room and you could edit anyone's.
    const owned = await prisma.section.findUnique({ where: { id: req.params.id }, select: { roomId: true } });
    if (!owned || owned.roomId !== room.id) return res.status(404).json({ error: "Section not found" });
    const section = await prisma.section.update({ where: { id: req.params.id }, data: { name: newName.trim().slice(0, 50) } });
    io.to(req.params.name).emit("channelsUpdated");
    res.json(section);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /api/rooms/:name/sections/:id
app.delete("/api/rooms/:name/sections/:id", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    // A match room's recorded creator is a party to it, not its owner.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !requestingUser?.isAdmin) return res.status(403).json({ error: "Unauthorized" });
    // Move section's channels to unsectioned
    const ownedSection = await prisma.section.findUnique({ where: { id: req.params.id }, select: { roomId: true } });
    if (!ownedSection || ownedSection.roomId !== room.id) return res.status(404).json({ error: "Section not found" });
    await prisma.channel.updateMany({ where: { sectionId: req.params.id }, data: { sectionId: null } });
    await prisma.section.delete({ where: { id: req.params.id } });
    io.to(req.params.name).emit("channelsUpdated");
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/rooms/:name/sub-debates — branch a message into a focused sub-debate channel
app.post("/api/rooms/:name/sub-debates", async (req, res) => {
  const userId = actorId(req)!;
  const { proposition, messageId, messagePreview } = req.body as {
    proposition: string; messageId?: string; messagePreview?: string;
  };
  if (!userId || !proposition?.trim()) return res.status(400).json({ error: "userId and proposition required" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    // A match is one debate between two people; it doesn't branch.
    if (isMatchRoomName(room.name)) return res.status(400).json({ error: "Matches don't have sub-debates." });
    // Nor DMs or bot rooms. DMs aren't isPrivate, so the gate below let anyone
    // inject channels into any DM (dm-<idA>-<idB>, from public user ids).
    if (room.isDM || room.name.startsWith("arena-")) return res.status(400).json({ error: "This room doesn't have sub-debates." });
    // Branching a sub-debate is a PARTICIPANT action — any debater may do it (the
    // client exposes it on every message), so this is intentionally not owner-only
    // like plain channel management. Public rooms stay open; the only real abuse is
    // an OUTSIDER injecting a channel into a PRIVATE room they were never admitted
    // to, so gate exactly that.
    if (room.isPrivate && !(await restUserInRoom(userId, room))) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    // A participant action, as above — which a fishbowl spectator isn't.
    if (await isFishbowlSpectator(userId, room)) return res.status(403).json({ error: SPECTATOR_WATCHES });
    const count = await (prisma as any).channel.count({ where: { roomId: room.id } });
    const channel = await (prisma as any).channel.create({
      data: {
        name: proposition.trim().slice(0, 60),
        roomId: room.id,
        order: count,
        isSubDebate: true,
        proposition: proposition.trim().slice(0, 300),
        parentMessageId: messageId ?? null,
        parentMessagePreview: messagePreview?.trim().slice(0, 200) ?? null,
      },
    });
    io.to(req.params.name).emit("channelsUpdated");
    res.json(channel);
  } catch (e) {
    console.error("[sub-debates]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/rooms/:name/channels/:id/sidebar — create (or return) sidebar for a channel
app.post("/api/rooms/:name/channels/:id/sidebar", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    if (isMatchRoomName(room.name)) return res.status(400).json({ error: "Matches don't have side chats." });
    if (room.isDM || room.name.startsWith("arena-")) return res.status(400).json({ error: "This room doesn't have side chats." });
    // The parent channel has to be this room's.
    if (!(await channelInRoom(req.params.id, room.id))) return res.status(404).json({ error: "Channel not found" });
    // Opening a side chat is a PARTICIPANT action ("all in regular rooms" per the
    // client), so it is not owner-only. Public rooms stay open; only block an
    // outsider creating a channel in a PRIVATE room they were never admitted to.
    if (room.isPrivate && !(await restUserInRoom(userId, room))) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    // Side chats are for the seated debaters; spectators have their own chat.
    if (await isFishbowlSpectator(userId, room)) return res.status(403).json({ error: SPECTATOR_WATCHES });
    const parentChannel = await prisma.channel.findUnique({ where: { id: req.params.id } });
    if (!parentChannel || parentChannel.roomId !== room.id) return res.status(404).json({ error: "Channel not found" });

    let sb = await (prisma as any).channel.findFirst({ where: { parentChannelId: req.params.id, isSidebar: true } });
    if (!sb) {
      const count = await prisma.channel.count({ where: { roomId: room.id } });
      sb = await (prisma as any).channel.create({
        data: { name: "side chat", roomId: room.id, isSidebar: true, parentChannelId: req.params.id, order: count },
      });
      channelSidebars.set(req.params.id, sb.id);
      io.to(req.params.name).emit("channelsUpdated");
      io.to(`channel:${req.params.id}`).emit("sidebarChannel", { id: sb.id, name: "side chat" });
    } else {
      channelSidebars.set(req.params.id, sb.id);
    }
    res.json(sb);
  } catch (e) {
    console.error("[sidebar create]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/rooms/:name/channels
app.post("/api/rooms/:name/channels", async (req, res) => {
  const userId = actorId(req)!;
  const { name: channelName, sectionId } = req.body as {name: string; sectionId?: string };
  if (!userId || !channelName?.trim()) return res.status(400).json({ error: "userId and name required" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    // A match room's recorded creator is a party to it, not its owner.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !requestingUser?.isAdmin) return res.status(403).json({ error: "Unauthorized" });
    const count = await prisma.channel.count({ where: { roomId: room.id } });
    const channel = await prisma.channel.create({
      data: { name: channelName.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40), roomId: room.id, sectionId: sectionId ?? null, order: count },
    });
    io.to(req.params.name).emit("channelsUpdated");
    res.json(channel);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/rooms/:name/channels/:id
app.patch("/api/rooms/:name/channels/:id", async (req, res) => {
  const userId = actorId(req)!;
  const { name: newName, sectionId, isOpinionated: chOpinionated } = req.body as {name?: string; sectionId?: string | null; isOpinionated?: boolean };
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    // A match room's recorded creator is a party to it, not its owner.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !requestingUser?.isAdmin) return res.status(403).json({ error: "Unauthorized" });
    // The channel — and any section it's moved to — has to be THIS room's.
    // Ownership was checked on :name and the write went to a bare :id.
    if (!(await channelInRoom(req.params.id, room.id))) return res.status(404).json({ error: "Channel not found" });
    if (sectionId) {
      const sec = await prisma.section.findUnique({ where: { id: sectionId }, select: { roomId: true } });
      if (!sec || sec.roomId !== room.id) return res.status(400).json({ error: "Section not found" });
    }
    const data: any = {};
    if (newName) data.name = newName.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
    if (sectionId !== undefined) data.sectionId = sectionId;
    if (chOpinionated !== undefined) data.isOpinionated = chOpinionated;
    const channel = await (prisma as any).channel.update({ where: { id: req.params.id }, data });
    io.to(req.params.name).emit("channelsUpdated");
    res.json(channel);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /api/rooms/:name/channels/:id
app.delete("/api/rooms/:name/channels/:id", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  try {
    const room = await prisma.room.findUnique({ where: { name: req.params.name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    // A match room's recorded creator is a party to it, not its owner.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !requestingUser?.isAdmin) return res.status(403).json({ error: "Unauthorized" });
    // Only one of THIS room's channels — the last-channel guard below counted
    // the caller's room while the delete went to any channel id at all.
    if (!(await channelInRoom(req.params.id, room.id))) return res.status(404).json({ error: "Channel not found" });
    // Don't allow deleting the last channel
    const count = await prisma.channel.count({ where: { roomId: room.id } });
    if (count <= 1) return res.status(400).json({ error: "Cannot delete the last channel." });
    await prisma.message.updateMany({ where: { channelId: req.params.id }, data: { channelId: null } });
    await prisma.channel.delete({ where: { id: req.params.id } });
    io.to(req.params.name).emit("channelsUpdated");
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/api/rooms/:name/auth", passwordLimiter, async (req, res) => {
  const name = req.params.name as string;
  const userId = actorId(req);
  const { password } = req.body as { password: string };
  if (!password) return res.status(400).json({ error: "Password required" });
  try {
    const room = await prisma.room.findUnique({ where: { name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    if (!room.isPrivate || !room.password) {
      // Membership isn't handed out here for rooms whose members are fixed —
      // a match's debaters, a bot room's player, a DM's two people. Any string
      // as the "password" made you a member of those (DMs aren't isPrivate), and
      // membership is what restUserInRoom reads as access.
      const fixed = isMatchRoomName(room.name) || room.name.startsWith("arena-") || room.isDM;
      if (userId && !fixed && !(await admitToRoom(userId, room as any))) {
        return res.status(409).json({ error: ROOM_FULL, code: "room_full" });
      }
      return res.json({ ok: true });
    }
    // Per-(user,room) brute-force brake, on top of the per-user passwordLimiter.
    if (userId && pwBlocked(userId, name)) return res.status(429).json({ error: "Too many attempts. Wait a minute and try again." });
    const valid = await bcrypt.compare(password, room.password);
    if (valid && userId) {
      pwClear(userId, name);
      // The right password gets you through the door, not past the limit.
      if (!(await admitToRoom(userId, room as any))) return res.status(409).json({ error: ROOM_FULL, code: "room_full" });
    } else if (!valid && userId) {
      pwRecordFail(userId, name);
    }
    res.json({ ok: valid });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/rooms/match", async (req, res) => {
  const prop = (req.query.proposition as string | undefined)?.trim();
  if (!prop || prop.length < 5) return res.json({ room: null });
  try {
    const rooms = await prisma.room.findMany({
      where: {
        proposition: { equals: prop, mode: "insensitive" },
        isDM: false,
        isPrivate: false,
        AND: [
          { NOT: { name: { startsWith: "arena-" } } },
          { NOT: { name: { startsWith: "comp-" } } },
          { NOT: { name: { startsWith: "trn-" } } },
        ],
      },
      take: 1,
      include: { _count: { select: { members: true } } },
    });
    // Never the password hash (a public room can still carry one from PATCH).
    const { password: _pw, ...found } = (rooms[0] ?? {}) as any;
    res.json({ room: rooms[0] ? found : null });
  } catch {
    res.status(500).json({ room: null });
  }
});

app.get("/api/rooms/:name", async (req, res) => {
  const { name } = req.params;
  try {
    const room = await prisma.room.findUnique({
      where: { name },
      include: { _count: { select: { messages: true } } },
    });
    if (!room) return res.status(404).json({ error: "Room not found" });
    // A DM's participants and message count, or a private room's details, are
    // its members' business — DM names are guessable from public user ids.
    if (!(await restMayReadRoomById(actorId(req), room.id))) return res.status(404).json({ error: "Room not found" });
    const { password: _pw, ...rest } = room as any;
    res.json(rest);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

app.patch("/api/rooms/:name", async (req, res) => {
  const { name } = req.params;
  const userId = actorId(req)!;
  const { description, proposition, maxMembers, isPrivate, password: newPassword, aiPersona, stances, isOpinionated, stanceCooldown } = req.body as {
    
    description?: string;
    proposition?: string;
    maxMembers?: number | null;
    isPrivate?: boolean;
    password?: string;
    aiPersona?: string | null;
    stances?: string[];
    isOpinionated?: boolean;
    stanceCooldown?: number;
  };
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  try {
    const room = await prisma.room.findUnique({ where: { name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    const isAdmin = requestingUser?.isAdmin ?? false;
    // Not a match room by its "creator", who is a debater in it: a password
    // locked the opponent out on reconnect, and a proposition changed what
    // every later claim is scored against.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !isAdmin) return res.status(403).json({ error: "Only the creator can edit this room" });

    const data: any = {};
    if (description !== undefined) data.description = description?.trim().slice(0, 200) || null;
    if (proposition !== undefined) data.proposition = proposition?.trim().slice(0, 300) || null;
    // The same range room creation enforces. Lowering it below the current
    // count keeps everyone in; it only stops new members.
    if (maxMembers !== undefined) {
      const m = maxMembers === null ? null : Math.round(Number(maxMembers));
      if (m !== null && (!Number.isFinite(m) || m < 2 || m > 500)) return res.status(400).json({ error: "Max members must be between 2 and 500." });
      data.maxMembers = m;
    }
    if (isPrivate !== undefined) {
      data.isPrivate = isPrivate;
      if (!isPrivate) data.password = null;
    }
    if (newPassword) data.password = await bcrypt.hash(newPassword, 10);
    if (aiPersona !== undefined) data.aiPersona = aiPersona?.trim().slice(0, 500) || null;
    if (isOpinionated !== undefined) data.isOpinionated = isOpinionated;

    const updated = await prisma.room.update({ where: { name }, data });
    const { password: _pw, ...rest } = updated as any;
    // Handle stanceCooldown via raw SQL (not in Prisma schema)
    let stanceCooldownVal = 0;
    try {
      if (stanceCooldown !== undefined) {
        const cooldownNum = Math.max(0, Math.round(stanceCooldown));
        await prisma.$executeRawUnsafe(`UPDATE "Room" SET "stanceCooldown" = $1 WHERE "id" = $2`, cooldownNum, updated.id);
        stanceCooldownVal = cooldownNum;
      } else {
        const coolRow = await prisma.$queryRawUnsafe<{ stanceCooldown: number | null }[]>(
          `SELECT "stanceCooldown" FROM "Room" WHERE "id" = $1`, updated.id
        );
        stanceCooldownVal = coolRow[0]?.stanceCooldown ?? 0;
      }
    } catch { /* stanceCooldown column may not exist yet */ }
    if (Array.isArray(stances)) {
      const cleanStances = stances.map((s: string) => s.trim()).filter(Boolean).slice(0, 6);
      await prisma.$executeRawUnsafe(
        `UPDATE "Room" SET "stances" = $1 WHERE "id" = $2`,
        JSON.stringify(cleanStances), updated.id
      );
      io.to(name).emit("stancesUpdated", cleanStances);
      resyncStructuredStances(name, cleanStances);
    }
    // Notify everyone in the room of updated meta
    io.to(name).emit("roomMeta", { ...rest, stanceCooldown: stanceCooldownVal });
    res.json({ ...rest, stanceCooldown: stanceCooldownVal });
  } catch {
    res.status(500).json({ error: "Failed to update room" });
  }
});

app.delete("/api/rooms/:name", async (req, res) => {
  const { name } = req.params;
  const userId = actorId(req)!;
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  try {
    const room = await prisma.room.findUnique({ where: { name } });
    if (!room) return res.status(404).json({ error: "Room not found" });
    const requestingUser = await prisma.user.findUnique({ where: { id: userId } });
    const isAdmin = requestingUser?.isAdmin ?? false;
    // A Battle Grounds challenger is its room's creator, and deleting the room
    // voids the match — so a player losing a ranked match could delete it and
    // never lose the rating. Matches end by their own rules, or by an admin.
    if ((room.creatorId !== userId || isMatchRoomName(room.name)) && !isAdmin) return res.status(403).json({ error: "Only the creator can delete this room" });
    io.to(name).emit("roomDeleted");
    // If this room backs a competitive/team match, retire the match record too —
    // otherwise its status stays 'active' and it lingers as a ghost in
    // /api/live-matches that links to a now-deleted room.
    await prisma.$executeRawUnsafe(
      `UPDATE "CompetitiveMatch" SET status='void', "completedAt"=NOW() WHERE "roomName"=$1 AND status IN ('active','closing','judging')`, name,
    ).catch(() => {});
    await prisma.$executeRawUnsafe(
      `UPDATE "TeamMatch" SET status='void', "completedAt"=NOW() WHERE "roomName"=$1 AND status IN ('active','judging')`, name,
    ).catch(() => {});
    await prisma.message.deleteMany({ where: { roomId: room.id } });
    await prisma.room.delete({ where: { name } });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to delete room" });
  }
});

// GET /api/channels/:id/polls — active polls for a channel
app.get("/api/channels/:id/polls", async (req, res) => {
  try {
    const ch = await (prisma as any).channel.findUnique({ where: { id: req.params.id }, select: { roomId: true } });
    if (!ch) return res.status(404).json({ error: "Channel not found" });
    if (!(await restMayReadRoomById(actorId(req), ch.roomId))) return res.status(403).json({ error: "You don't have access to this room." });
    const polls = await (prisma as any).poll.findMany({
      where: { channelId: req.params.id, closedAt: null },
      include: { votes: true },
      orderBy: { createdAt: "desc" },
    });
    res.json(polls);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/channels/:id/claims — all claims for a channel with credibility scores
app.get("/api/channels/:id/claims", heavyReadLimiter, async (req, res) => {
  try {
    // Claim text is message content: same access as the channel's messages.
    const ch = await (prisma as any).channel.findUnique({ where: { id: req.params.id }, select: { roomId: true } });
    if (!ch) return res.status(404).json({ error: "Channel not found" });
    if (!(await restMayReadRoomById(actorId(req), ch.roomId))) return res.status(403).json({ error: "You don't have access to this room." });
    const claims = await (prisma as any).claim.findMany({
      where: { channelId: req.params.id },
      include: { _count: { select: { challenges: true } } },
      orderBy: { createdAt: "asc" },
    });
    const claimantIds: string[] = [...new Set<string>(claims.map((c: any) => c.claimantId as string))];
    const credScores: Record<string, any> = {};
    for (const uid of claimantIds) {
      credScores[uid] = await computeCredibility(uid, prisma);
    }
    res.json({ claims: claims.map((c: any) => ({ ...c, challengeCount: c._count.challenges, _count: undefined })), credScores });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/users/search?q=&excludeId=
// Finding a person to friend, DM, or invite to a debate.
//
// Raw SQL, not prisma.user.findMany: isBot and deletedAt are raw-SQL columns
// absent from schema.prisma, so naming them in a Prisma `where` throws at
// runtime. Both filters are the point of this query — practice bots are not
// people you can befriend, and a deleted account must not be re-surfaced under
// the `deleted_<id>` name the tombstone gives it.
app.get("/api/users/search", async (req, res) => {
  const q = ((req.query.q as string) ?? "").trim();
  const excludeId = (req.query.excludeId as string | undefined) ?? "";
  if (!q) return res.json([]);
  // Escape LIKE wildcards so a query of "%" doesn't match the whole table.
  const needle = `%${q.replace(/([\\%_])/g, "\\$1")}%`;
  try {
    const users = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, username, "avatarUrl" FROM "User"
        WHERE username ILIKE $1 ESCAPE '\\'
          AND "deletedAt" IS NULL AND NOT "isBot"
          AND id <> $2
        ORDER BY username ASC LIMIT 8`,
      needle, excludeId);
    res.json(users);
  } catch (e) {
    console.error("[users search]", e);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Friends ───────────────────────────────────────────────────────────────
// A basic friend graph: a directed request row that flips 'pending' → 'accepted'.
// The (unordered) pair is unique, so there is at most one row between two users.
// Identity always comes from actorId(req); the body only names the *other* user.

app.get("/api/friends", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT f.id, f.status, f."requesterId", f."addresseeId", f."createdAt",
              u.id AS other_id, u.username, u."avatarUrl"
         FROM "Friendship" f
         JOIN "User" u ON u.id = CASE WHEN f."requesterId" = $1 THEN f."addresseeId" ELSE f."requesterId" END
        WHERE f."requesterId" = $1 OR f."addresseeId" = $1
        ORDER BY f."createdAt" DESC`, userId);
    const friends: any[] = [], incoming: any[] = [], outgoing: any[] = [];
    for (const r of rows) {
      const person = { id: r.other_id, username: r.username, avatarUrl: r.avatarUrl ?? null };
      if (r.status === "accepted") friends.push({ ...person, online: userSockets.has(r.other_id) });
      else if (r.addresseeId === userId) incoming.push({ requestId: r.id, createdAt: r.createdAt, ...person });
      else outgoing.push({ requestId: r.id, ...person });
    }
    // Online friends first, then alphabetical.
    friends.sort((a, b) => (Number(b.online) - Number(a.online)) || a.username.localeCompare(b.username));
    res.json({ friends, incoming, outgoing });
  } catch (e) { console.error("[friends list]", e); res.status(500).json({ error: "Server error" }); }
});

// Counts only — polled by the rail for the Friends badge.
app.get("/api/friends/summary", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT (COUNT(*) FILTER (WHERE status='pending' AND "addresseeId" = $1))::int AS incoming,
              (COUNT(*) FILTER (WHERE status='accepted'))::int AS friends
         FROM "Friendship" WHERE "requesterId" = $1 OR "addresseeId" = $1`, userId);
    const r = rows[0] ?? {};
    res.json({ incoming: Number(r.incoming ?? 0), friends: Number(r.friends ?? 0) });
  } catch { res.json({ incoming: 0, friends: 0 }); }
});

app.post("/api/friends/request", friendsLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  const targetUsername = String(req.body?.targetUsername ?? "").trim();
  const targetId0 = String(req.body?.targetId ?? "").trim();
  if (!targetUsername && !targetId0) return res.status(400).json({ error: "Who do you want to add?" });
  try {
    const target = targetId0
      ? await prisma.user.findUnique({ where: { id: targetId0 }, select: { id: true, username: true } })
      : await prisma.user.findFirst({ where: { username: { equals: targetUsername, mode: "insensitive" } }, select: { id: true, username: true } });
    if (!target) return res.status(404).json({ error: "No such user." });
    if (target.id === userId) return res.status(400).json({ error: "You can't add yourself." });
    const existing = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, status, "requesterId" FROM "Friendship"
        WHERE ("requesterId" = $1 AND "addresseeId" = $2) OR ("requesterId" = $2 AND "addresseeId" = $1) LIMIT 1`,
      userId, target.id);
    const ex = existing[0];
    if (ex) {
      if (ex.status === "accepted") return res.status(409).json({ error: "You're already friends." });
      if (ex.requesterId === userId) return res.status(409).json({ error: "Request already sent." });
      // They already requested you → accept it (mutual add).
      await prisma.$executeRawUnsafe(`UPDATE "Friendship" SET status='accepted', "respondedAt"=NOW() WHERE id = $1`, ex.id);
      emitFriends(target.id); emitFriends(userId);
      return res.json({ ok: true, status: "accepted" });
    }
    const out = await prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*)::int AS n FROM "Friendship" WHERE "requesterId" = $1 AND status='pending'`, userId);
    if (Number(out[0]?.n ?? 0) >= 100) return res.status(429).json({ error: "You have too many pending requests." });
    // Race-safe: two people adding each other at once both pass the SELECT above,
    // so the INSERT can lose to the unordered-pair unique index. DO NOTHING instead
    // of 500ing, then re-resolve (accept if they beat us to it, else report state).
    const inserted = await prisma.$executeRawUnsafe(
      `INSERT INTO "Friendship" ("id","requesterId","addresseeId","status") VALUES (gen_random_uuid()::text,$1,$2,'pending')
       ON CONFLICT (LEAST("requesterId","addresseeId"), GREATEST("requesterId","addresseeId")) DO NOTHING`,
      userId, target.id);
    if (inserted === 0) {
      const now = await prisma.$queryRawUnsafe<any[]>(
        `SELECT id, status, "requesterId" FROM "Friendship"
          WHERE ("requesterId" = $1 AND "addresseeId" = $2) OR ("requesterId" = $2 AND "addresseeId" = $1) LIMIT 1`,
        userId, target.id);
      const n = now[0];
      if (n && n.status === "pending" && n.requesterId !== userId) {
        await prisma.$executeRawUnsafe(`UPDATE "Friendship" SET status='accepted', "respondedAt"=NOW() WHERE id = $1`, n.id);
        emitFriends(target.id); emitFriends(userId);
        return res.json({ ok: true, status: "accepted" });
      }
      emitFriends(target.id); emitFriends(userId);
      return res.json({ ok: true, status: n?.status === "accepted" ? "accepted" : "pending" });
    }
    emitFriends(target.id); emitFriends(userId);
    res.json({ ok: true, status: "pending" });
  } catch (e) { console.error("[friend request]", e); res.status(500).json({ error: "Server error" }); }
});

app.post("/api/friends/respond", friendsLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  const requestId = String(req.body?.requestId ?? "").trim();
  const accept = req.body?.accept === true;
  if (!requestId) return res.status(400).json({ error: "requestId required." });
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, "requesterId", "addresseeId", status FROM "Friendship" WHERE id = $1 LIMIT 1`, requestId);
    const fr = rows[0];
    if (!fr) return res.status(404).json({ error: "Request not found." });
    if (fr.addresseeId !== userId) return res.status(403).json({ error: "That request isn't yours to answer." });
    if (fr.status !== "pending") return res.status(409).json({ error: "That request was already handled." });
    if (accept) {
      await prisma.$executeRawUnsafe(`UPDATE "Friendship" SET status='accepted', "respondedAt"=NOW() WHERE id = $1`, requestId);
    } else {
      await prisma.$executeRawUnsafe(`DELETE FROM "Friendship" WHERE id = $1`, requestId);
    }
    emitFriends(fr.requesterId); emitFriends(userId);
    res.json({ ok: true, status: accept ? "accepted" : "declined" });
  } catch (e) { console.error("[friend respond]", e); res.status(500).json({ error: "Server error" }); }
});

// Remove a friend, or cancel a pending request — either direction.
app.post("/api/friends/remove", friendsLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  const targetId = String(req.body?.targetId ?? "").trim();
  if (!targetId) return res.status(400).json({ error: "targetId required." });
  try {
    await prisma.$executeRawUnsafe(
      `DELETE FROM "Friendship" WHERE ("requesterId" = $1 AND "addresseeId" = $2) OR ("requesterId" = $2 AND "addresseeId" = $1)`,
      userId, targetId);
    emitFriends(targetId); emitFriends(userId);
    res.json({ ok: true });
  } catch (e) { console.error("[friend remove]", e); res.status(500).json({ error: "Server error" }); }
});

// GET /api/notifications?userId=
app.get("/api/notifications", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    const notifs = await (prisma as any).notification.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    res.json(notifs);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/notifications/read
app.patch("/api/notifications/read", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    await (prisma as any).notification.updateMany({ where: { userId, read: false }, data: { read: true } });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /api/notifications — "Clear all". Persists the clear so dismissed
// notifications don't reappear on the next fetch (i.e. after a refresh). Keeps
// UNRESOLVED invites: for a room/DM invite the notification is the invite record
// itself (respondInvite resolves it by notifId), so deleting one would strand an
// invite the user can no longer accept or decline.
app.delete("/api/notifications", async (req, res) => {
  const userId = actorId(req)!;
  if (!userId) return res.status(400).json({ error: "userId required" });
  try {
    await (prisma as any).notification.deleteMany({
      where: { userId, NOT: { type: "invite", resolved: false } },
    });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});


// ── Legal / agreements ──────────────────────────────────────────────────────
// Whether the signed-in user has accepted the CURRENT agreements version.
app.get("/api/legal/status", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in" });
  try {
    const rows = await prisma.$queryRawUnsafe<{ v: string | null }[]>(
      `SELECT "acceptedAgreementsVersion" AS v FROM "User" WHERE id = $1`, userId,
    );
    res.json({ accepted: rows[0]?.v === AGREEMENTS_VERSION, currentVersion: AGREEMENTS_VERSION });
  } catch (e) { console.error("[legal/status]", e); res.status(500).json({ error: "Server error" }); }
});

// Record acceptance of the current agreements version.
app.post("/api/legal/accept", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in" });
  try {
    await prisma.$executeRawUnsafe(
      `UPDATE "User" SET "acceptedAgreementsVersion" = $1, "acceptedAgreementsAt" = NOW() WHERE id = $2`,
      AGREEMENTS_VERSION, userId,
    );
    res.json({ ok: true, version: AGREEMENTS_VERSION });
  } catch (e) { console.error("[legal/accept]", e); res.status(500).json({ error: "Server error" }); }
});

// ── Data rights (GDPR/CCPA-style access & erasure) ──────────────────────────
// Download a machine-readable copy of the signed-in user's data.
app.get("/api/me/export", exportLimiter, async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in" });
  try {
    const q = (sql: string) => prisma.$queryRawUnsafe<any[]>(sql, userId).catch(() => [] as any[]);
    const [account] = await q(`SELECT id, username, email, bio, "avatarUrl", "createdAt", "isAdmin", elo, "arenaElo", "rapidElo", "dailyStreak", "longestStreak", "acceptedAgreementsVersion", "acceptedAgreementsAt" FROM "User" WHERE id = $1`);
    const messages       = await q(`SELECT id, content, "roomId", "channelId", "createdAt" FROM "Message" WHERE "userId" = $1 ORDER BY "createdAt"`);
    const claims         = await q(`SELECT id, text, status, score, "roomId", "createdAt" FROM "Claim" WHERE "claimantId" = $1 ORDER BY "createdAt"`);
    const beliefs        = await q(`SELECT "propositionId", stance, confidence FROM "UserBelief" WHERE "userId" = $1`);
    const roomMemberships = await q(`SELECT "roomId", role, "joinedAt" FROM "RoomMember" WHERE "userId" = $1`);
    const notifications  = await q(`SELECT type, "roomName", content, read, "createdAt" FROM "Notification" WHERE "userId" = $1`);
    const competitive    = await q(`SELECT "roomName", "challengerId", "challengedId", "winnerId", verdict, status, "completedAt" FROM "CompetitiveMatch" WHERE "challengerId" = $1 OR "challengedId" = $1`);
    const arena          = await q(`SELECT "roomName", "botId", winner, verdict, ranked, "createdAt" FROM "ArenaMatch" WHERE "userId" = $1`);
    const payload = { exportedAt: new Date().toISOString(), account, messages, claims, beliefs, roomMemberships, notifications, matches: { competitive, arena } };
    res.setHeader("Content-Disposition", `attachment; filename="grounds-for-debate-data.json"`);
    res.setHeader("Content-Type", "application/json");
    res.send(JSON.stringify(payload, null, 2));
  } catch (e) { console.error("[me/export]", e); res.status(500).json({ error: "Server error" }); }
});

// Delete the signed-in user's account: irreversibly de-identify the profile,
// disable login, and purge private communications and tokens. Debate content is
// retained but attributed to a de-identified user, so shared debates and other
// players' match history stay intact.
app.post("/api/me/delete", async (req, res) => {
  const userId = actorId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in" });
  try {
    // Stop the money BEFORE destroying the account, and refuse to proceed if we
    // can't. This used to de-identify the row while leaving the Stripe
    // subscription live — and because the same statement overwrites username,
    // email and password and drops the reset tokens, the person could never sign
    // back in, and /api/billing/portal needs a live session. The result was a
    // recurring charge with no access and no way to cancel from inside the
    // product, against a page that promises "Cancel anytime".
    const subRows = await prisma.$queryRawUnsafe<{ stripeSubscriptionId: string | null }[]>(
      `SELECT "stripeSubscriptionId" FROM "User" WHERE id = $1`, userId,
    ).catch(() => [] as any[]);
    const subId = subRows[0]?.stripeSubscriptionId ?? null;
    if (subId && stripe) {
      try {
        await stripe.subscriptions.cancel(subId);
      } catch (e: any) {
        // Already gone at Stripe's end is a success for our purposes; anything
        // else means we cannot guarantee the billing stops, so we stop instead.
        const code = e?.code ?? e?.raw?.code;
        if (code !== "resource_missing") {
          console.error("[me/delete] subscription cancel failed", { userId, subId, code, message: e?.message });
          return res.status(503).json({
            error: "We couldn't cancel your subscription just now, so we haven't deleted your account — "
                 + "deleting it would leave you being billed with no way to stop it. "
                 + "Please try again in a few minutes, or cancel from Manage subscription on the Grounds Pro page first.",
            code: "cancel_failed",
          });
        }
      }
    }

    const deadPass = await bcrypt.hash(`deleted-${userId}-${Math.random()}`, 10);
    await prisma.$executeRawUnsafe(
      `UPDATE "User" SET username = $2, email = $3, password = $4,
         bio = NULL, "avatarUrl" = NULL, "emailVerified" = NULL, "deletedAt" = NOW(),
         "isPro" = false, "proStatus" = 'deleted',
         "stripeCustomerId" = NULL, "stripeSubscriptionId" = NULL, "proCurrentPeriodEnd" = NULL,
         "proCancelAtPeriodEnd" = false, "proEventAt" = NULL
       WHERE id = $1`,
      userId, `deleted_${userId}`, `${userId}@deleted.invalid`, deadPass,
    );
    // Kill the cached "not deleted" answer this same session just populated,
    // otherwise the account keeps working until the TTL lapses. Exact in-process;
    // another instance would still carry its own negative for up to DELETED_TTL_MS.
    deletedUsers.add(userId);
    liveUntil.delete(userId);

    await prisma.$executeRawUnsafe(`DELETE FROM "Notification" WHERE "userId" = $1 OR "fromUserId" = $1`, userId).catch(() => {});
    // Their direct messages. The comment above always promised "private
    // communications" are purged, and DMs weren't: every message the user
    // sent in a DM stayed, readable by the other person under "Former member".
    // The other person's own messages are theirs and stay. (Reactions and any
    // claim rows on these messages go with them — both cascade.) Not wrapped in
    // a swallowed catch: a privacy deletion that silently failed would be
    // reported as done.
    await prisma.$executeRawUnsafe(
      `DELETE FROM "Message" WHERE "userId" = $1
         AND "roomId" IN (SELECT id FROM "Room" WHERE "isDM" = true)`, userId);
    await prisma.$executeRawUnsafe(`DELETE FROM "PasswordResetToken" WHERE "userId" = $1`, userId).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "EmailVerificationToken" WHERE "userId" = $1`, userId).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "DebateQueue" WHERE "userId" = $1`, userId).catch(() => {});
    res.json({ ok: true });
  } catch (e) { console.error("[me/delete]", e); res.status(500).json({ error: "Server error" }); }
});

const PORT = process.env.PORT ?? 3001;

async function start() {
  // Before anything else. Without the secret no session token can be opened, so
  // every request would arrive anonymous — and a server that can't tell who is
  // calling has no business accepting connections. Refusing to boot makes that
  // a single obvious line at deploy time instead of a site that looks up but is
  // signed out for everyone.
  assertAuthConfigured();
  console.log("[Auth] Session token verification ready");

  try {
    await prisma.$executeRawUnsafe("SELECT 1");
    console.log("[DB] Connected");
  } catch (e) {
    console.error("[DB] Connection failed:", e);
  }

  // Ensure GraphNodeMessage table exists — Railway migration history can get out of sync.
  // One statement per call — see the Claim block.
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "GraphNodeMessage" (
        "id" TEXT NOT NULL,
        "nodeId" TEXT NOT NULL,
        "messageId" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "GraphNodeMessage_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "GraphNodeMessage_nodeId_messageId_key"
        ON "GraphNodeMessage"("nodeId", "messageId")
    `);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'GraphNodeMessage_nodeId_fkey'
        ) THEN
          ALTER TABLE "GraphNodeMessage"
            ADD CONSTRAINT "GraphNodeMessage_nodeId_fkey"
            FOREIGN KEY ("nodeId") REFERENCES "GraphNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'GraphNodeMessage_messageId_fkey'
        ) THEN
          ALTER TABLE "GraphNodeMessage"
            ADD CONSTRAINT "GraphNodeMessage_messageId_fkey"
            FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    console.log("[DB] GraphNodeMessage table ready");
  } catch (e) {
    console.error("[DB] GraphNodeMessage setup failed:", e);
  }

  // Ensure Poll tables exist. One statement per call — see the Claim block.
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Poll" (
        "id" TEXT NOT NULL, "roomId" TEXT NOT NULL, "channelId" TEXT,
        "question" TEXT NOT NULL, "options" TEXT[] NOT NULL, "createdBy" TEXT NOT NULL,
        "closedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "Poll_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "PollVote" (
        "id" TEXT NOT NULL, "pollId" TEXT NOT NULL, "userId" TEXT NOT NULL, "option" TEXT NOT NULL,
        CONSTRAINT "PollVote_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "PollVote_pollId_userId_key" ON "PollVote"("pollId", "userId")`);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Poll_roomId_fkey') THEN
          ALTER TABLE "Poll" ADD CONSTRAINT "Poll_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PollVote_pollId_fkey') THEN
          ALTER TABLE "PollVote" ADD CONSTRAINT "PollVote_pollId_fkey" FOREIGN KEY ("pollId") REFERENCES "Poll"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    console.log("[DB] Poll tables ready");
  } catch (e) {
    console.error("[DB] Poll tables setup failed:", e);
  }

  // Ensure Claim tables exist.
  //
  // ONE STATEMENT PER CALL. $executeRawUnsafe goes through a prepared statement,
  // which Postgres refuses to give more than one command (42601), so a batched
  // block like this threw on every boot and the catch swallowed it. Existing
  // databases already had these tables from an earlier migration, which is why
  // nothing appeared broken — but a FRESH database would silently never get
  // them, and the first claim staked would fail.
  try {
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ClaimStatus') THEN
          CREATE TYPE "ClaimStatus" AS ENUM ('PENDING', 'SUPPORTED', 'REFUTED', 'CONTESTED');
        END IF;
      END $$;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Claim" (
        "id" TEXT NOT NULL, "messageId" TEXT NOT NULL, "roomId" TEXT NOT NULL,
        "channelId" TEXT, "claimantId" TEXT NOT NULL, "text" TEXT NOT NULL,
        "status" "ClaimStatus" NOT NULL DEFAULT 'PENDING', "verdict" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "Claim_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ClaimChallenge" (
        "id" TEXT NOT NULL, "claimId" TEXT NOT NULL, "challengerId" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "ClaimChallenge_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Claim_messageId_fkey') THEN
          ALTER TABLE "Claim" ADD CONSTRAINT "Claim_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Claim_roomId_fkey') THEN
          ALTER TABLE "Claim" ADD CONSTRAINT "Claim_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ClaimChallenge_claimId_fkey') THEN
          ALTER TABLE "ClaimChallenge" ADD CONSTRAINT "ClaimChallenge_claimId_fkey" FOREIGN KEY ("claimId") REFERENCES "Claim"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    console.log("[DB] Claim tables ready");
  } catch (e) {
    console.error("[DB] Claim tables setup failed:", e);
  }

  // Ensure User profile columns exist (Railway migration history can get out of sync)
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "bio" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "avatarUrl" TEXT`);
    console.log("[DB] User profile columns ready");
  } catch (e) {
    console.error("[DB] User profile columns setup failed:", e);
  }

  // Ensure debate position tables and Room.proposition exist
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "proposition" TEXT`);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DebatePosition') THEN
          CREATE TYPE "DebatePosition" AS ENUM ('FOR', 'AGAINST', 'NEUTRAL');
        END IF;
      END $$
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "UserPosition" (
        "id"        TEXT         NOT NULL,
        "userId"    TEXT         NOT NULL,
        "roomId"    TEXT         NOT NULL,
        "position"  TEXT         NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "UserPosition_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UserPosition_userId_roomId_key"
        ON "UserPosition"("userId", "roomId")
    `);
    // Sub-debate (channel) positions live in their own table so they survive a
    // restart the same way room positions do.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ChannelPosition" (
        "id"        TEXT         NOT NULL,
        "userId"    TEXT         NOT NULL,
        "channelId" TEXT         NOT NULL,
        "position"  TEXT         NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "ChannelPosition_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ChannelPosition_userId_channelId_key"
        ON "ChannelPosition"("userId", "channelId")
    `);
    console.log("[DB] Debate position tables ready");
  } catch (e) {
    console.error("[DB] Debate position tables setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Claim" ADD COLUMN IF NOT EXISTS "relevance" FLOAT NOT NULL DEFAULT 1.0;
    `);
    console.log("[DB] Claim relevance column ready");
  } catch (e) {
    console.error("[DB] Claim relevance column setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "isSidebar" BOOLEAN NOT NULL DEFAULT false;
    `);
    console.log("[DB] Channel isSidebar column ready");
  } catch (e) {
    console.error("[DB] Channel isSidebar column setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "isSubDebate" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "proposition" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "parentMessageId" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "parentMessagePreview" TEXT`);
    console.log("[DB] Channel sub-debate columns ready");
  } catch (e) {
    console.error("[DB] Channel sub-debate columns setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "stances" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "UserPosition" ALTER COLUMN "position" TYPE TEXT USING "position"::text`);
    console.log("[DB] Stances and position columns ready");
  } catch (e) {
    console.error("[DB] Stances/position column setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "parentChannelId" TEXT;
    `);
    console.log("[DB] Channel parentChannelId column ready");
  } catch (e) {
    console.error("[DB] Channel parentChannelId column setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "isOpinionated" BOOLEAN NOT NULL DEFAULT false;`);
    console.log("[DB] Room isOpinionated column ready");
  } catch (e) {
    console.error("[DB] Room isOpinionated column setup failed:", e);
  }
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "isOpinionated" BOOLEAN NOT NULL DEFAULT false;`);
    console.log("[DB] Channel isOpinionated column ready");
  } catch (e) {
    console.error("[DB] Channel isOpinionated column setup failed:", e);
  }
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "stanceCooldown" INTEGER NOT NULL DEFAULT 0;`);
    console.log("[DB] Room stanceCooldown column ready");
  } catch (e) {
    console.error("[DB] Room stanceCooldown column setup failed:", e);
  }

  // Moderation: per-room moderators + slow mode + room lock. RoomModerator is its
  // own table because public rooms have no RoomMember row to carry a role.
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RoomModerator" (
        "id"        TEXT         NOT NULL,
        "roomId"    TEXT         NOT NULL,
        "userId"    TEXT         NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "RoomModerator_pkey" PRIMARY KEY ("id")
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "RoomModerator_roomId_userId_key" ON "RoomModerator"("roomId", "userId")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "RoomModerator_roomId_idx" ON "RoomModerator"("roomId")`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "slowModeSeconds" INTEGER NOT NULL DEFAULT 0`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "isLocked" BOOLEAN NOT NULL DEFAULT false`);
    console.log("[DB] Moderation (moderators, slow mode, lock) ready");
  } catch (e) {
    console.error("[DB] Moderation setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Notification" (
        "id"           TEXT NOT NULL PRIMARY KEY,
        "userId"       TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
        "type"         TEXT NOT NULL,
        "roomId"       TEXT,
        "roomName"     TEXT,
        "channelId"    TEXT,
        "fromUserId"   TEXT,
        "fromUsername" TEXT,
        "content"      TEXT,
        "read"         BOOLEAN NOT NULL DEFAULT false,
        "resolved"     BOOLEAN NOT NULL DEFAULT false,
        "accepted"     BOOLEAN,
        "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Notification_userId_idx" ON "Notification"("userId");`);
    console.log("[DB] Notification table ready");
  } catch (e) {
    console.error("[DB] Notification table setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Friendship" (
        "id"          TEXT NOT NULL PRIMARY KEY,
        "requesterId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
        "addresseeId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
        "status"      TEXT NOT NULL DEFAULT 'pending',
        "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "respondedAt" TIMESTAMP(3)
      );
    `);
    // At most one relationship between any two users, in either direction.
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Friendship_pair_key" ON "Friendship"(LEAST("requesterId","addresseeId"), GREATEST("requesterId","addresseeId"));`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Friendship_addressee_idx" ON "Friendship"("addresseeId");`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Friendship_requester_idx" ON "Friendship"("requesterId");`);
    console.log("[DB] Friendship table ready");
  } catch (e) {
    console.error("[DB] Friendship table setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "editedAt" TIMESTAMP(3)`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3)`);
    console.log("[DB] Message edit/delete columns ready");
  } catch (e) {
    console.error("[DB] Message edit/delete columns setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "isFishbowl" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "fishbowlSeats" INTEGER`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "RoomMember" ADD COLUMN IF NOT EXISTS "role" TEXT NOT NULL DEFAULT 'PARTICIPANT'`);
    console.log("[DB] Fishbowl columns ready");
  } catch (e) {
    console.error("[DB] Fishbowl columns setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "isSpectatorChat" BOOLEAN NOT NULL DEFAULT false`);
    console.log("[DB] Channel isSpectatorChat column ready");
  } catch (e) {
    console.error("[DB] Channel isSpectatorChat column setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Reaction" (
        "id"        TEXT NOT NULL PRIMARY KEY,
        "messageId" TEXT NOT NULL REFERENCES "Message"("id") ON DELETE CASCADE,
        "userId"    TEXT NOT NULL,
        "username"  TEXT NOT NULL,
        "emoji"     TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Reaction_messageId_userId_emoji_key" ON "Reaction"("messageId","userId","emoji");`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Reaction_messageId_idx" ON "Reaction"("messageId");`);
    console.log("[DB] Reaction table ready");
  } catch (e) {
    console.error("[DB] Reaction table setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "isBotRoom" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "botId" TEXT`);
    console.log("[DB] Bot room columns ready");
  } catch (e) {
    console.error("[DB] Bot room columns setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ArenaMatch" (
        "id"          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "roomName"    TEXT NOT NULL UNIQUE,
        "userId"      TEXT NOT NULL,
        "botId"       TEXT NOT NULL,
        "winner"      TEXT NOT NULL,
        "verdict"     TEXT NOT NULL,
        "scoreImpact" DOUBLE PRECISION NOT NULL,
        "createdAt"   TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // Only matches on a vetted, two-sided curated claim count toward arena ELO
    // and the leaderboard — custom free-text topics are unranked practice. This
    // is what stops farming a bot you've dealt an indefensible stance.
    await prisma.$executeRawUnsafe(`ALTER TABLE "ArenaMatch" ADD COLUMN IF NOT EXISTS "ranked" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ArenaMatch_userId_idx" ON "ArenaMatch"("userId")`);
    console.log("[DB] ArenaMatch table ready");
  } catch (e) {
    console.error("[DB] ArenaMatch table setup failed:", e);
  }

  // ── Custom AI opponents (Grounds Pro) ────────────────────────────────────────
  // A user-authored sparring partner: a name plus a free-text persona, run through
  // the same Arena engine as the curated roster.
  //
  // `botUserId` is the User row this bot posts as, minted once at creation with a
  // uniquely-suffixed username. It exists because the engine used to find a bot's
  // account by `username = <bot name>`, and registration validates nothing — so a
  // custom bot named after a real account would have upserted onto that person's
  // row and posted as them. Custom bots resolve by this id and never by name.
  //
  // `tier` drives length/think-time only. These matches are always unranked, so a
  // self-assigned tier can't be used to inflate arena ELO.
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "CustomBot" (
        "id"        TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "ownerId"   TEXT NOT NULL,
        "name"      TEXT NOT NULL,
        "persona"   TEXT NOT NULL,
        "tier"      SMALLINT NOT NULL DEFAULT 3,
        "botUserId" TEXT,
        "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CustomBot_ownerId_idx" ON "CustomBot"("ownerId","createdAt")`);

    // ── Community library ──
    // Publishing is OPT-IN and off by default: a persona is free text one user
    // wrote, and sharing it puts that text in front of strangers AND drives an
    // LLM on their behalf, so it should never happen by accident.
    // `hidden` is an admin takedown that outranks the owner's isPublic.
    // `uses` counts starts by people OTHER than the author, so "popular" can't be
    // farmed by replaying your own bot.
    await prisma.$executeRawUnsafe(`ALTER TABLE "CustomBot" ADD COLUMN IF NOT EXISTS "isPublic" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "CustomBot" ADD COLUMN IF NOT EXISTS "hidden" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "CustomBot" ADD COLUMN IF NOT EXISTS "uses" INTEGER NOT NULL DEFAULT 0`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CustomBot_library_idx" ON "CustomBot"("isPublic","hidden","uses" DESC)`);

    // One report per person per persona — the PK makes re-reporting a no-op, so
    // the count is "how many DISTINCT people objected" rather than how many times
    // one person clicked. That's the only version of the number worth auto-acting
    // on (see AUTO_HIDE_REPORTS).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "CustomBotReport" (
        "botId"      TEXT NOT NULL,
        "reporterId" TEXT NOT NULL,
        "reason"     TEXT NOT NULL DEFAULT '',
        "createdAt"  TIMESTAMP NOT NULL DEFAULT NOW(),
        PRIMARY KEY ("botId","reporterId")
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CustomBotReport_botId_idx" ON "CustomBotReport"("botId")`);
    console.log("[DB] CustomBot table ready");
  } catch (e) {
    console.error("[DB] CustomBot table setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "matchConfig" TEXT`);
    console.log("[DB] matchConfig column ready");
  } catch (e) {
    console.error("[DB] matchConfig column setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "elo" INTEGER NOT NULL DEFAULT 1200`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "arenaElo" INTEGER NOT NULL DEFAULT 1200`);
    // Rapid Fire has its own ladder so short, stranger-matched rounds can't move
    // the Battle Grounds rating.
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "rapidElo" INTEGER NOT NULL DEFAULT 1200`);
    // Team matches likewise: they moved the Battle Grounds "elo", the 1v1
    // ladder, from a result you shared with teammates.
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "teamElo" INTEGER NOT NULL DEFAULT 1200`);
    // Pro entitlement + Stripe linkage (see the Billing/Pro section).
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isPro" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "stripeCustomerId" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "stripeSubscriptionId" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "proStatus" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "proCurrentPeriodEnd" TIMESTAMP(3)`);
    // Set when a subscriber has cancelled but is still inside the period they
    // paid for. Without it the billing page told them their plan "renews".
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "proCancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false`);
    // The generation time of the last subscription event applied to this user,
    // so an out-of-order retry can't overwrite newer state.
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "proEventAt" TIMESTAMP(3)`);
    // Tournaments. Hosting is Pro; entering is free; the matches are unranked.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Tournament" (
        "id"            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "hostId"        TEXT NOT NULL,
        "name"          TEXT NOT NULL,
        "claim"         TEXT NOT NULL,
        "propositionId" TEXT,
        "categoryId"    TEXT,
        "size"          INTEGER NOT NULL,
        "winCondition"  TEXT NOT NULL,
        "status"        TEXT NOT NULL DEFAULT 'open',
        "championId"    TEXT,
        "createdAt"     TIMESTAMP NOT NULL DEFAULT NOW(),
        "startedAt"     TIMESTAMP,
        "completedAt"   TIMESTAMP
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Tournament_status_idx" ON "Tournament"("status","createdAt")`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "TournamentEntrant" (
        "id"           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "tournamentId" TEXT NOT NULL,
        "userId"       TEXT NOT NULL,
        "seed"         INTEGER,
        "joinedAt"     TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE ("tournamentId","userId")
      )
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "TournamentMatch" (
        "id"           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "tournamentId" TEXT NOT NULL,
        "round"        INTEGER NOT NULL,
        "slot"         INTEGER NOT NULL,
        "playerA"      TEXT,
        "playerB"      TEXT,
        "roomName"     TEXT,
        "winnerId"     TEXT,
        "status"       TEXT NOT NULL DEFAULT 'pending',
        UNIQUE ("tournamentId","round","slot")
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TournamentMatch_room_idx" ON "TournamentMatch"("roomName")`);
    // Invite-only brackets. Same shape as a private room: a bcrypt hash, and the
    // host is always admitted without it.
    await prisma.$executeRawUnsafe(`ALTER TABLE "Tournament" ADD COLUMN IF NOT EXISTS "isPrivate" BOOLEAN NOT NULL DEFAULT false`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Tournament" ADD COLUMN IF NOT EXISTS "password" TEXT`);
    // Which side each seat of a fixture argues. Set per SLOT, not per player, so
    // a later round can say "the winner of Bout 1 argues FOR" before anyone knows
    // who that is.
    await prisma.$executeRawUnsafe(`ALTER TABLE "TournamentMatch" ADD COLUMN IF NOT EXISTS "stanceA" TEXT NOT NULL DEFAULT 'affirmative'`);

    // Webhook idempotency: one row per Stripe event id that has been handled.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "StripeEvent" (
        "id"         TEXT PRIMARY KEY,
        "type"       TEXT,
        "receivedAt" TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StripeEvent_receivedAt_idx" ON "StripeEvent"("receivedAt")`);
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "User_stripeSubscriptionId_key" ON "User"("stripeSubscriptionId")`);
    console.log("[DB] User.elo column ready");
  } catch (e) {
    console.error("[DB] User.elo setup failed:", e);
  }

  // Per-category rubric averages + daily activity streak (for profile + medals)
  try {
    for (const col of ["avgClaimScore", "avgAccuracy", "avgRelevance", "avgEvidence", "avgLogic", "avgImpact"]) {
      await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "${col}" DOUBLE PRECISION NOT NULL DEFAULT 0`);
    }
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "claimsRated" INTEGER NOT NULL DEFAULT 0`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "dailyStreak" INTEGER NOT NULL DEFAULT 0`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "longestStreak" INTEGER NOT NULL DEFAULT 0`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "lastActiveDay" DATE`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "featuredMedals" TEXT`);
    console.log("[DB] User rubric-average + streak columns ready");
  } catch (e) {
    console.error("[DB] User rubric-average/streak setup failed:", e);
  }

  // Agreement acceptance (Terms/Privacy/Community Guidelines) + soft-delete marker.
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "acceptedAgreementsVersion" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "acceptedAgreementsAt" TIMESTAMP(3)`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3)`);
    console.log("[DB] User agreement-acceptance columns ready");
  } catch (e) {
    console.error("[DB] User agreement-acceptance setup failed:", e);
  }

  // Bots post as real User rows, and every bot message stakes and evaluates a
  // Claim under that row — which is exactly what the Grounds Score is computed
  // from. So the practice opponents were accumulating a public score and turning
  // up on the leaderboard beside the humans. Mark them once here rather than
  // re-deriving "is this a bot" in every ranking query.
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isBot" BOOLEAN NOT NULL DEFAULT false`);
    // Both bot-creation paths mint the row with a @veritas.internal address; the
    // custom ones are also pointed at by CustomBot.botUserId. Backfill covers
    // every bot that already exists.
    await prisma.$executeRawUnsafe(
      `UPDATE "User" SET "isBot" = true WHERE "isBot" = false AND email LIKE '%@veritas.internal'`);
    await prisma.$executeRawUnsafe(
      `UPDATE "User" SET "isBot" = true WHERE "isBot" = false AND id IN (
         SELECT "botUserId" FROM "CustomBot" WHERE "botUserId" IS NOT NULL)`).catch(() => {});
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "User_isBot_idx" ON "User"("isBot")`);
    console.log("[DB] Bot accounts marked");
  } catch (e) {
    console.error("[DB] Bot account marking failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Challenge" (
        "id"           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "userId"       TEXT NOT NULL,
        "claim"        TEXT NOT NULL,
        "stance"       TEXT NOT NULL,
        "winCondition" TEXT NOT NULL,
        "status"       TEXT NOT NULL DEFAULT 'open',
        "createdAt"    TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Challenge_status_idx" ON "Challenge"("status")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Challenge_userId_idx" ON "Challenge"("userId")`);
    // Set when the challenger picked from the curated set rather than writing
    // their own. The claim TEXT is still copied onto the row so a challenge stays
    // readable if the proposition is later retired or reworded — this column is
    // the provenance, not the source of truth for display.
    await prisma.$executeRawUnsafe(`ALTER TABLE "Challenge" ADD COLUMN IF NOT EXISTS "propositionId" TEXT`);
    console.log("[DB] Challenge table ready");
  } catch (e) {
    console.error("[DB] Challenge table setup failed:", e);
  }

  // ── The belief layer ─────────────────────────────────────────────────────────
  // What each user actually thinks, collected by the deck ahead of any match.
  // Rapid pairing reads this to find a real disagreement instead of dealing a
  // random side, so these tables are upstream of the queue below.
  //
  // NOTE: deliberately not "UserPosition" — that model already exists in
  // schema.prisma and means something else entirely (your FOR/AGAINST stance
  // within one room). A belief is about a claim and outlives any debate.
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Proposition" (
        "id"         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "text"       TEXT NOT NULL UNIQUE,
        "categoryId" TEXT NOT NULL,
        "status"     TEXT NOT NULL DEFAULT 'draft',   -- draft | live | retired
        "source"     TEXT NOT NULL DEFAULT 'ai',      -- seed | ai | user
        "createdAt"  TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Proposition_status_idx" ON "Proposition"("status","categoryId")`);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "UserBelief" (
        "id"            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "userId"        TEXT NOT NULL,
        "propositionId" TEXT NOT NULL,
        "stance"        TEXT NOT NULL,                -- agree | disagree | skip
        "confidence"    SMALLINT,                     -- 1 = held, 2 = strongly held; null for skip
        "createdAt"     TIMESTAMP NOT NULL DEFAULT NOW(),
        "updatedAt"     TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE ("userId","propositionId")
      )
    `);
    // Pairing's hot path: given a proposition, who holds the opposite side.
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "UserBelief_prop_stance_idx" ON "UserBelief"("propositionId","stance")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "UserBelief_userId_idx" ON "UserBelief"("userId")`);

    // Every time someone's mind actually moves. This is the log the whole
    // product is arguing for, so it's kept separately from the current state
    // rather than overwritten — "changed my mind 4 times" is a credential.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "BeliefChange" (
        "id"             TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "userId"         TEXT NOT NULL,
        "propositionId"  TEXT NOT NULL,
        "fromStance"     TEXT NOT NULL,
        "toStance"       TEXT NOT NULL,
        "fromConfidence" SMALLINT,
        "toConfidence"   SMALLINT,
        "roomName"       TEXT,                        -- the debate that moved it, if any
        "createdAt"      TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "BeliefChange_userId_idx" ON "BeliefChange"("userId","createdAt")`);

    // One row per (user, rapid round) once they've answered the post-debate
    // "did that move you?". It makes the aftermath idempotent: the prompt asks
    // once and the answer lands once, so re-opening the result modal — which
    // remounts the component and resets its in-memory guards — cannot log a
    // second BeliefChange for the same debate and inflate the one metric this
    // whole loop exists to measure.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RapidAftermathAnswered" (
        "userId"     TEXT NOT NULL,
        "roomName"   TEXT NOT NULL,
        "answeredAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        PRIMARY KEY ("userId","roomName")
      )
    `);
    console.log("[DB] Belief layer ready");
  } catch (e) {
    console.error("[DB] Belief layer setup failed:", e);
  }

  // Rapid Fire waiting pool. One row per waiting user; rows are claimed by the
  // pairing routine and deleted, so this table is empty at rest.
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "DebateQueue" (
        "id"         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "userId"     TEXT NOT NULL UNIQUE,
        "categoryId" TEXT,                                  -- null = any category
        "joinedAt"   TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "DebateQueue_joinedAt_idx" ON "DebateQueue"("joinedAt")`);
    // Anyone left in the pool from a previous process is gone — sockets died with it.
    await prisma.$executeRawUnsafe(`DELETE FROM "DebateQueue"`);
    console.log("[DB] DebateQueue table ready");
  } catch (e) {
    console.error("[DB] DebateQueue table setup failed:", e);
  }

  // Seed the catalog claims as live so any deploy has a deck on day one.
  // Idempotent: ON CONFLICT (text) DO NOTHING never duplicates, and never
  // resurrects a claim an admin has since retired.
  try {
    const seeded = await seedFromCatalog(prisma);
    console.log(seeded ? `[DB] Seeded ${seeded} catalog propositions as live` : "[DB] Catalog already seeded");
  } catch (e) {
    console.error("[DB] Catalog seed failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "CompetitiveMatch" (
        "id"                   TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "challengeId"          TEXT NOT NULL,
        "challengerId"         TEXT NOT NULL,
        "challengedId"         TEXT NOT NULL,
        "challengerStance"     TEXT NOT NULL,
        "challengedStance"     TEXT NOT NULL,
        "roomName"             TEXT NOT NULL UNIQUE,
        "status"               TEXT NOT NULL DEFAULT 'active',
        "winnerId"             TEXT,
        "verdict"              TEXT,
        "challengerEloBefore"  INTEGER,
        "challengedEloBefore"  INTEGER,
        "challengerEloAfter"   INTEGER,
        "challengedEloAfter"   INTEGER,
        "createdAt"            TIMESTAMP NOT NULL DEFAULT NOW(),
        "completedAt"          TIMESTAMP
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CompetitiveMatch_challengerId_idx" ON "CompetitiveMatch"("challengerId")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CompetitiveMatch_challengedId_idx" ON "CompetitiveMatch"("challengedId")`);
    // Rapid Fire rounds are CompetitiveMatch rows too — they just settle on a
    // separate ladder, so completion needs to tell them apart.
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "isRapid" BOOLEAN NOT NULL DEFAULT FALSE`);
    // Set on a bracket match. Its presence is what makes the match unranked —
    // a tournament must not be a way to buy rating.
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "tournamentId" TEXT`);
    // A Rapid Fire round is paired from a queue, so it has no Challenge row.
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ALTER COLUMN "challengeId" DROP NOT NULL`);
    // Who ended a Rapid round without the other side's agreement, and why:
    // 'active' (the opponent was still arguing — counts toward the daily cap)
    // or 'quiet' (the opponent had stopped replying — doesn't).
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "forcedEndBy" TEXT`);
    // The round's named moments (comeback, clutch, upset…), as JSON — see
    // computeMatchMoments. Set once, when the match is decided.
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "moments" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "forcedEndReason" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "forcedEndAt" TIMESTAMP`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CompetitiveMatch_forcedEnd_idx" ON "CompetitiveMatch"("forcedEndBy","forcedEndAt")`);
    console.log("[DB] CompetitiveMatch table ready");
  } catch (e) {
    console.error("[DB] CompetitiveMatch table setup failed:", e);
  }

  // ── Team competitive: pre-formed teams (invite friends, 1v1–3v3) ──────────────
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Challenge" ADD COLUMN IF NOT EXISTS "teamSize" INTEGER NOT NULL DEFAULT 1`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ChallengeMember" (
        "id"          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "challengeId" TEXT NOT NULL,
        "userId"      TEXT NOT NULL,
        "side"        TEXT NOT NULL,                        -- 'A' | 'B'
        "role"        TEXT NOT NULL DEFAULT 'member',       -- 'captain' | 'member'
        "status"      TEXT NOT NULL DEFAULT 'invited',      -- 'invited' | 'accepted'
        "createdAt"   TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE ("challengeId","userId")
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ChallengeMember_challengeId_idx" ON "ChallengeMember"("challengeId")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ChallengeMember_user_status_idx" ON "ChallengeMember"("userId","status")`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "TeamMatch" (
        "id"          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "challengeId" TEXT NOT NULL,
        "roomName"    TEXT NOT NULL UNIQUE,
        "topic"       TEXT NOT NULL,
        "teamSize"    INTEGER NOT NULL,
        "sideAStance" TEXT NOT NULL,
        "teamA"       TEXT NOT NULL,                        -- JSON array of userIds
        "teamB"       TEXT NOT NULL,                        -- JSON array of userIds
        "status"      TEXT NOT NULL DEFAULT 'active',       -- 'active' | 'complete'
        "winningSide" TEXT,                                 -- 'A' | 'B'
        "verdict"     TEXT,
        "eloBefore"   TEXT,                                 -- JSON map userId -> elo
        "eloAfter"    TEXT,                                 -- JSON map userId -> elo
        "createdAt"   TIMESTAMP NOT NULL DEFAULT NOW(),
        "completedAt" TIMESTAMP
      )
    `);
    // Which rating a team match moves. NULL on matches from before team play
    // had its own ladder: those moved the Battle Grounds "elo", and the curves
    // read this to put each one on the ladder it actually changed.
    await prisma.$executeRawUnsafe(`ALTER TABLE "TeamMatch" ADD COLUMN IF NOT EXISTS "ladder" TEXT`);
    console.log("[DB] Team competitive tables ready");
  } catch (e) {
    console.error("[DB] Team competitive table setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "UserLessonProgress" (
        "id"          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "userId"      TEXT NOT NULL,
        "seriesSlug"  TEXT NOT NULL,
        "lessonSlug"  TEXT NOT NULL,
        "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE ("userId", "seriesSlug", "lessonSlug")
      )
    `);
    console.log("[DB] UserLessonProgress table ready");
  } catch (e) {
    console.error("[DB] UserLessonProgress table setup failed:", e);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "UserPuzzleProgress" (
        "id"          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "userId"      TEXT NOT NULL,
        "puzzleId"    TEXT NOT NULL,
        "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE ("userId", "puzzleId")
      )
    `);
    console.log("[DB] UserPuzzleProgress table ready");
  } catch (e) {
    console.error("[DB] UserPuzzleProgress table setup failed:", e);
  }

  // Claim rubric columns (added after initial schema — safe to run repeatedly)
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Claim" ADD COLUMN IF NOT EXISTS "score"    DOUBLE PRECISION`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Claim" ADD COLUMN IF NOT EXISTS "evidence" INTEGER`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Claim" ADD COLUMN IF NOT EXISTS "logic"    INTEGER`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Claim" ADD COLUMN IF NOT EXISTS "impact"   INTEGER`);
    console.log("[DB] Claim rubric columns ready");
  } catch (e) {
    console.error("[DB] Claim rubric columns setup failed:", e);
  }

  // Proposition bar on live matches. Carries over any rows from the old
  // "BetMarket" table, which held the same bar plus betting columns.
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "MatchProposition" (
        "id"           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        "roomName"     TEXT NOT NULL UNIQUE,
        "matchType"    TEXT NOT NULL,                        -- '1v1' | 'team'
        "sideA"        TEXT NOT NULL,                        -- JSON array of userIds
        "sideB"        TEXT NOT NULL,                        -- JSON array of userIds
        "labelA"       TEXT NOT NULL,
        "labelB"       TEXT NOT NULL,
        "priceA"       DOUBLE PRECISION NOT NULL DEFAULT 0.5,-- side A's share of the bar; B = 1 - A
        "lastExchange" INTEGER NOT NULL DEFAULT 0,
        "status"       TEXT NOT NULL DEFAULT 'open',         -- 'open' | 'settled'
        "winningSide"  TEXT,                                 -- 'A' | 'B' | null (draw)
        "createdAt"    TIMESTAMP NOT NULL DEFAULT NOW(),
        "settledAt"    TIMESTAMP
      )
    `);
    await prisma.$executeRawUnsafe(`
      INSERT INTO "MatchProposition" ("id","roomName","matchType","sideA","sideB","labelA","labelB","priceA","lastExchange","status","winningSide","createdAt","settledAt")
      SELECT "id","roomName","matchType","sideA","sideB","labelA","labelB","priceA","lastExchange","status","winningSide","createdAt","settledAt"
      FROM "BetMarket"
      ON CONFLICT ("roomName") DO NOTHING
    `).catch(() => { /* no legacy table — nothing to carry over */ });

    // One row per exchange: the bar's shape over the course of a match. The bar
    // itself is a single mutable value, so without this the trajectory is gone the
    // instant it changes — and it can never be backfilled, only collected forward.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "MatchPropositionPoint" (
        "id"       BIGSERIAL PRIMARY KEY,
        "roomName" TEXT NOT NULL,
        "exchange" INTEGER NOT NULL,
        "priceA"   DOUBLE PRECISION NOT NULL,
        "at"       TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MatchPropositionPoint_room_idx" ON "MatchPropositionPoint"("roomName","exchange")`);

    // What each judge said, for every judged 1v1. Exists so the decision to let
    // the rubric decide ranked matches can be made on measured agreement rather
    // than on a hunch — and so it can be audited afterwards.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "JudgeShadow" (
        "roomName"       TEXT PRIMARY KEY,
        "liveWinnerId"   TEXT,
        "rubricWinnerId" TEXT,
        "agreed"         BOOLEAN,
        "scoreA"         DOUBLE PRECISION,
        "scoreB"         DOUBLE PRECISION,
        "claimsA"        INTEGER NOT NULL DEFAULT 0,
        "claimsB"        INTEGER NOT NULL DEFAULT 0,
        "mode"           TEXT NOT NULL DEFAULT 'shadow',
        "at"             TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    console.log("[DB] Proposition table ready");
  } catch (e) {
    console.error("[DB] Proposition table setup failed:", e);
  }

  // Drop the retired betting feature's storage.
  try {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "BetPosition"`);
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "GavelTxn"`);
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "BetMarket"`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "User" DROP COLUMN IF EXISTS "gavels"`);
    console.log("[DB] Betting storage removed");
  } catch (e) {
    console.error("[DB] Betting teardown failed:", e);
  }

  // ── Analytics storage ────────────────────────────────────────────────────────
  // Columns and indexes behind /api/analytics/me. Deliberately its OWN block with
  // one statement per call: the neighbouring "Claim tables" block is a single
  // multi-statement $executeRawUnsafe, which Postgres rejects with 42601 on every
  // boot and its own catch swallows — anything appended there would never run.
  //
  // The arena ELO columns exist because that ladder's history is the one thing
  // that cannot be reconstructed: ArenaMatch records scoreImpact and nothing about
  // the rating. They stay NULL on every pre-deploy row forever, so the endpoint
  // reports when collection started rather than drawing a curve that pretends to
  // begin at signup. categoryId/propositionId are denormalised because the only
  // category carrier today is Room.matchConfig, and deleting a room destroys it
  // while the match row survives as an orphan.
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "ArenaMatch" ADD COLUMN IF NOT EXISTS "arenaEloBefore" INTEGER`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "ArenaMatch" ADD COLUMN IF NOT EXISTS "arenaEloAfter" INTEGER`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "ArenaMatch" ADD COLUMN IF NOT EXISTS "categoryId" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "ArenaMatch" ADD COLUMN IF NOT EXISTS "propositionId" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "categoryId" TEXT`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "CompetitiveMatch" ADD COLUMN IF NOT EXISTS "propositionId" TEXT`);

    // "Claim" is the largest table in the schema and had no index beyond its
    // primary key, so the per-user rubric-trend GROUP BY was a sequential scan.
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Claim_claimant_created_idx" ON "Claim"("claimantId","createdAt")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CompetitiveMatch_completedAt_idx" ON "CompetitiveMatch"("completedAt")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CompetitiveMatch_pair_idx" ON "CompetitiveMatch"("challengerId","challengedId")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ArenaMatch_user_created_idx" ON "ArenaMatch"("userId","createdAt")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TeamMatch_status_completed_idx" ON "TeamMatch"("status","completedAt")`);
    console.log("[DB] Analytics columns ready");
  } catch (e) {
    console.error("[DB] Analytics setup failed:", e);
  }

  // One-shot backfill of the denormalised category, recovering history for rounds
  // whose Room still exists. Its OWN try/catch and a shape guard on the cast: no
  // query in this file has ever cast matchConfig to jsonb, most rows are NULL, and
  // a single malformed value would abort the block above before its indexes ran.
  // A failure here is acceptable — every read already treats NULL as uncategorised.
  try {
    await prisma.$executeRawUnsafe(`
      UPDATE "CompetitiveMatch" cm
         SET "categoryId"    = NULLIF(r."matchConfig"::jsonb->>'categoryId',''),
             "propositionId" = NULLIF(r."matchConfig"::jsonb->>'propositionId','')
        FROM "Room" r
       WHERE r.name = cm."roomName" AND cm."categoryId" IS NULL AND cm."isRapid" = TRUE
         AND r."matchConfig" IS NOT NULL AND left(btrim(r."matchConfig"), 1) = '{'
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE "ArenaMatch" am
         SET "propositionId" = p.id, "categoryId" = p."categoryId"
        FROM "Room" r
        JOIN "Proposition" p ON p.id = NULLIF(r."matchConfig"::jsonb->>'propositionId','')
       WHERE r.name = am."roomName" AND am."categoryId" IS NULL AND am."ranked" = TRUE
         AND r."matchConfig" IS NOT NULL AND left(btrim(r."matchConfig"), 1) = '{'
    `);
    console.log("[DB] Analytics backfill ready");
  } catch (e) {
    console.error("[DB] Analytics backfill failed (non-fatal):", e);
  }

  // Close out ranked matches nobody came back to. Started after the schema is
  // ready so the first pass can't race the boot DDL, and unref'd so it never
  // holds the process open. Runs once at boot to clear anything already stranded.
  sweepAbandonedBattleMatches().catch(() => {});
  setInterval(() => { sweepAbandonedBattleMatches().catch(() => {}); }, BG_ABANDON_SWEEP_MS).unref?.();
  setInterval(() => { sweepAbandonedArenaMatches().catch(() => {}); }, ARENA_ABANDON_SWEEP_MS).unref?.();

  httpServer.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

start();
