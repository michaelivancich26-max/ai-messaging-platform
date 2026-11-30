"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { getSocket } from "@/lib/socket";
import ChatWindow from "@/components/ChatWindow";
import MessageInput from "@/components/MessageInput";
import FunctionsBar from "@/components/FunctionsBar";
import PollBanner from "@/components/PollBanner";
import PollCard, { type Poll } from "@/components/PollCard";
import SummarizeModal from "@/components/SummarizeModal";
import RoomPanel from "@/components/RoomPanel";
import ConfirmModal from "@/components/ConfirmModal";
import Sidebar from "@/components/Sidebar";
import ArenaSidebar from "@/components/ArenaSidebar";
import ChannelList, { type Channel } from "@/components/ChannelList";
import type { ChatMessage, ClaimInfo, CredScore, DebatePosition, UserPositionEntry, DebateTurnState } from "@/lib/types";
import DebateHeader from "@/components/DebateHeader";
import TurnBanner from "@/components/TurnBanner";
import UserProfileModal from "@/components/UserProfileModal";
import SidebarChat from "@/components/SidebarChat";
import RapidAftermath from "@/components/RapidAftermath";
import RapidThread, { type RapidSide } from "@/components/RapidThread";
import { playStamp, playSwing, playMoment, sfxMuted, setSfxMuted } from "@/lib/sfx";
import MatchMoments from "@/components/MatchMoments";
import MatchCoach from "@/components/MatchCoach";
import SubDebateModal from "@/components/SubDebateModal";
import ScoreBreakdownPanel from "@/components/ScoreBreakdownPanel";
import type { RoomMeta } from "@/components/RoomPanel";
import { getBotById } from "@/lib/bots";
import { api } from "@/lib/api";
import { MessageSquarePlus } from "@/lib/icons";
import { roomTitle } from "@/lib/roomNames";

// roomName -> a "left this Rapid round" about to be sent. Navigating away from a
// live round is leaving it, but an unmount isn't always a navigation: StrictMode
// and Fast Refresh unmount and immediately remount in development. So the leave
// is sent a beat later, and a remount of the same room cancels it. Kept on
// globalThis because Fast Refresh re-executes this module: a module-level Map
// would be replaced, the remount couldn't find the old timer to cancel, and
// saving this file during a live round would forfeit it.
const pendingRapidLeave: Map<string, ReturnType<typeof setTimeout>> =
  ((globalThis as any).__pendingRapidLeave ??= new Map());

// Messages each side needs before a Rapid round can produce a result. Mirrors
// RAPID_MIN_MESSAGES on the server.
const RAPID_FLOOR = 3;

// A swing: the bar moving this much (0–1) in one update. Big ones get the
// louder treatment.
const SWING_MIN = 0.08;
const SWING_BIG = 0.15;

// Mirrors isMatchRoomName on the server: comp-… (Rapid, Battle Grounds, team)
// and trn-… (tournament bracket matches).
function isMatchRoomName(name: string): boolean {
  return name.startsWith("comp-") || name.startsWith("trn-");
}

// How long "is typing…" lasts without a fresh typing event. MessageInput
// re-announces every 3s while typing continues.
const TYPING_TTL_MS = 6000;

export default function RoomPage() {
  const { roomId } = useParams<{ roomId: string }>();
  const router = useRouter();
  const { data: session, status } = useSession({ required: true, onUnauthenticated() { router.push("/"); } });

  // DMs moved to /messages. Old dm-<id>-<id> links (bookmarks, stale
  // notifications) land here — send them to the Messages surface instead of
  // rendering a debate room stripped of its debate parts.
  useEffect(() => {
    if (roomId?.startsWith("dm-")) router.replace("/messages");
  }, [roomId, router]);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab] = useState<"room" | "settings" | "ai">("room");
  const [scorePanelOpen, setScorePanelOpen] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [summarizeModalOpen, setSummarizeModalOpen] = useState(false);
  const [onlineMembers, setOnlineMembers] = useState<{ userId: string; username: string; role?: string }[]>([]);
  const [myFishbowlRole, setMyFishbowlRole] = useState<"PARTICIPANT" | "SPECTATOR" | null>(null);
  const [seatRequests, setSeatRequests] = useState<{ userId: string; username: string }[]>([]);
  const [roomMeta, setRoomMeta] = useState<RoomMeta | null>(null);
  const [typingUsers, setTypingUsers] = useState<Map<string, string>>(new Map());
  const [streamingMsgs, setStreamingMsgs] = useState<Map<string, { text: string; sarcasm: boolean; isMention?: boolean }>>(new Map());
  const [activeChannel, setActiveChannel] = useState<Channel | null>(null);
  const [channelRefresh, setChannelRefresh] = useState(0);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [pollSuggestion, setPollSuggestion] = useState<{ question: string; options: string[] } | null>(null);
  const [activePolls, setActivePolls] = useState<Poll[]>([]);
  const [claims, setClaims] = useState<Record<string, ClaimInfo>>({});
  const [credibilityScores, setCredibilityScores] = useState<Record<string, CredScore>>({});
  const [positions, setPositions] = useState<Record<string, UserPositionEntry>>({});
  const [myPosition, setMyPosition] = useState<DebatePosition | null>(null);
  const [debateTurn, setDebateTurn] = useState<DebateTurnState | null>(null);
  const [defaultDebateMode, setDefaultDebateMode] = useState<"open" | "structured">("open"); // room default that seeds new channels
  const [passVote, setPassVote] = useState<{ side: string; voters: string[]; needed: number } | null>(null);
  const [profileModal, setProfileModal] = useState<{ userId: string; username: string } | null>(null);
  const [subDebateModal, setSubDebateModal] = useState<{ messageId: string; content: string } | null>(null);
  const [subDebateCreating, setSubDebateCreating] = useState(false);
  const [stances, setStances] = useState<string[]>([]);
  const [myLastSwitchedAt, setMyLastSwitchedAt] = useState<number | null>(null);
  const [channelPositions, setChannelPositions] = useState<Record<string, Record<string, UserPositionEntry>>>({});
  const [sidebarChannel, setSidebarChannel] = useState<{ id: string; name: string } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarMessages, setSidebarMessages] = useState<ChatMessage[]>([]);
  const [spectatorChatChannelId, setSpectatorChatChannelId] = useState<string | null>(null);
  const [spectatorChatOpen, setSpectatorChatOpen] = useState(false);
  const [spectatorChatMessages, setSpectatorChatMessages] = useState<ChatMessage[]>([]);
  const spectatorChatChannelRef = useRef<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteQuery, setInviteQuery] = useState("");
  const [inviteResults, setInviteResults] = useState<{ id: string; username: string }[]>([]);
  const [inviteStatus, setInviteStatus] = useState<Record<string, "sending" | "sent" | "error">>({});
  const [toast, setToast] = useState<string | null>(null);
  // Moderation
  const [moderatorIds, setModeratorIds] = useState<string[]>([]);
  const [mutedUserIds, setMutedUserIds] = useState<string[]>([]);   // for roster badges
  const [myMuteUntil, setMyMuteUntil] = useState<number | null>(null); // 0 = indefinite, ms = expiry, null = not muted
  const [cooldownUntil, setCooldownUntil] = useState(0);   // slow-mode: ms timestamp I can next send
  const [nowTs, setNowTs] = useState(0);                   // ticks the slow-mode / mute countdown
  const sidebarChannelRef = useRef<{ id: string; name: string } | null>(null);
  // Mobile: "channels" shows channel list, "chat" shows the chat area
  const [mobileView, setMobileView] = useState<"channels" | "chat">(
    (roomId.startsWith("dm-") || roomId.startsWith("arena-") || isMatchRoomName(roomId)) ? "chat" : "channels"
  );
  const messageRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const bottomRef = useRef<HTMLDivElement>(null);
  // Ref so reconnect handler can always see the latest active channel without stale closure
  const activeChannelRef = useRef<Channel | null>(null);

  const isBotRoom = roomId.startsWith("arena-");
  // A match: Rapid, Battle Grounds and team rounds (comp-…) and tournament
  // bracket matches (trn-…). Bracket rooms were missed by every comp- check, so
  // the page treated them as group rooms: "Select a channel", no composer, no
  // way to play — every bracket stalled in round one.
  const isCompetitiveRoom = isMatchRoomName(roomId);
  // Spectator mode: ?spectate=1 → read-only viewing, never drives the match
  const [isSpectator, setIsSpectator] = useState(false);
  useEffect(() => {
    if (typeof window !== "undefined") {
      setIsSpectator(new URLSearchParams(window.location.search).get("spectate") === "1");
    }
  }, []);
  const [matchState, setMatchState] = useState<"active" | "judging" | "ended">("active");
  // A Rapid Fire round that ended with nobody far enough ahead to call it.
  const [voidedReason, setVoidedReason] = useState<string | null>(null);
  const [roomFullMsg, setRoomFullMsg] = useState<string | null>(null);
  // Ending a Rapid round on the bar takes both sides. These track who has
  // offered so far — one press settles nothing.
  const [moveOnMine, setMoveOnMine] = useState(false);
  const [moveOnTheirs, setMoveOnTheirs] = useState(false);
  // Both agreed; the server is waiting on the last verdicts before it reads
  // the bar. Shown as its own state so the pause doesn't look like a hang.
  const [rapidScoring, setRapidScoring] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [barExplainerOpen, setBarExplainerOpen] = useState(false);
  // Lets a viewer dismiss the end-of-match result overlay to read the transcript underneath.
  const [resultDismissed, setResultDismissed] = useState(false);
  const [matchResult, setMatchResult] = useState<{
    winner: "human" | "bot";
    verdict: string;
    scoreImpact: number;
    botId: string;
    botName?: string | null;   // custom opponents aren't in the static BOTS list
    // competitive fields
    isCompetitive?: boolean;
    winnerId?: string;
    challengerId?: string;
    challengedId?: string;
    challengerEloChange?: number;
    challengedEloChange?: number;
    challengerEloAfter?: number;
    // Named moments (comeback, clutch, upset…), decided by the server at settle.
    moments?: { key: string; title: string; detail: string }[];
    challengedEloAfter?: number;
    // team fields
    isTeam?: boolean;
    winningSide?: "A" | "B";
    teamA?: string[];
    teamB?: string[];
    eloBefore?: Record<string, number>;
    eloAfter?: Record<string, number>;
  } | null>(null);
  const [propositionScore, setPropositionScore] = useState(50); // 0=bot winning, 100=human winning
  // The live proposition bar (sharpened), shown to all parties in competitive rooms
  const [propPriceA, setPropPriceA] = useState(0.5);
  // Rapid's moments, as they happen. Verdicts that arrived live get a stamp
  // (cleared when it has played); a big move of the bar is a swing,
  // credited to the reply whose verdict caused it.
  const [freshVerdicts, setFreshVerdicts] = useState<Record<string, { status: string; key: number }>>({});
  const [swing, setSwing] = useState<{ messageId: string | null; deltaA: number; authorIsA: boolean | null; key: number } | null>(null);
  const [sfxOn, setSfxOn] = useState(true);
  useEffect(() => { setSfxOn(!sfxMuted()); }, []);
  const lastPriceRef = useRef<number | null>(null);
  const lastVerdictRef = useRef<{ messageId: string; claimantId: string; at: number } | null>(null);
  const momentKey = useRef(0);
  const [propLabels, setPropLabels] = useState<{ a: string; b: string } | null>(null);
  const [timeLeft, setTimeLeft] = useState<number | null>(null); // seconds remaining
  const lastScoredLenRef = useRef(0);

  const username: string = (session?.user as any)?.username ?? session?.user?.name ?? "anon";
  const userId: string = (session?.user as any)?.id ?? "";
  // Socket handlers need to tell "my offer" from "theirs" without re-subscribing
  // every time the session object identity changes.
  const userIdRef = useRef(userId);
  useEffect(() => { userIdRef.current = userId; }, [userId]);
  const isAdmin: boolean = (session?.user as any)?.isAdmin ?? false;
  // A match's recorded creator is one of its debaters (or the bracket's host);
  // that gives no owner powers there — the server refuses them — so none show.
  const isOwner = roomMeta?.creatorId === userId && !isMatchRoomName(roomId);
  const isModerator = moderatorIds.includes(userId);
  // A fishbowl spectator watches: no side, no floor, no votes, no challenges,
  // no branching (the server refuses each). Only sending was hidden before.
  const fishbowlSpectator = !!(roomMeta as any)?.isFishbowl && myFishbowlRole === "SPECTATOR";
  // Moderation applies to regular debate rooms, not DMs or match rooms (arena/comp/trn).
  const isModeratableRoom = !roomId.startsWith("dm-") && !roomId.startsWith("arena-") && !isMatchRoomName(roomId);
  const canModerate = isModeratableRoom && (isOwner || isAdmin || isModerator);
  const [dmPartner, setDmPartner] = useState<string | null>(null);

  const SERVER = process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:3001";

  useEffect(() => {
    if (status !== "authenticated" || !userId || !roomId) return;
    if (!roomId.startsWith("dm-")) return;
    api(`${SERVER}/api/dm?userId=${userId}`)
      .then((r) => r.json())
      .then((dms: Array<{ name: string; participant1Id: string; participant2Id: string }>) => {
        const dm = dms.find((d) => d.name === roomId);
        if (!dm) return;
        const otherId = dm.participant1Id === userId ? dm.participant2Id : dm.participant1Id;
        return api(`${SERVER}/api/users?excludeId=${userId}`)
          .then((r) => r.json())
          .then((users: Array<{ id: string; username: string }>) => {
            const other = users.find((u) => u.id === otherId);
            if (other) setDmPartner(other.username);
          });
      })
      .catch(() => {});
  }, [status, userId, roomId]);

  useEffect(() => {
    if (status !== "authenticated") return;

    console.log("[Room] status=authenticated userId=", userId, "username=", username);
    const socket = getSocket();
    const roomPassword = sessionStorage.getItem(`room-pw:${roomId}`) ?? undefined;

    // Track whether this is a reconnect (vs. the initial connect).
    // On initial connect the auto-join effect handles joinChannel.
    // On reconnects we must re-send it ourselves since the server loses room membership.
    let initialConnectDone = socket.connected; // already connected = first connect already fired
    const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
    function rejoin() {
      socket.emit("joinRoom", { roomId, roomName: roomId, password: roomPassword });
      if (initialConnectDone && activeChannelRef.current) {
        // Reconnect: restore channel room (server lost it on disconnect)
        socket.emit("joinChannel", { channelId: activeChannelRef.current.id });
      }
      initialConnectDone = true;
    }
    socket.on("connect", rejoin);
    if (socket.connected) rejoin();
    // A named handler, so cleanup removes only this one. A bare
    // socket.off("connect_error") also stripped lib/socket.ts's own handler —
    // the one that refreshes an expired token and retries — so after leaving
    // any room, an expired session could never reconnect.
    const onConnectError = (err: Error) => console.error("[Socket] connect_error", err.message);
    socket.on("connect_error", onConnectError);
    // The server answers a refused send (not your turn, round over, too long…)
    // with "error" and nothing else. Leaving the optimistic copy up showed a
    // message the opponent never got — in Rapid, the sender then sat waiting
    // for a reply to it while the server waited for them: a deadlock. A real
    // message that does land is still appended by the "message" handler.
    socket.on("error", ({ message }: { message: string }) => { setToast(message); dropLastOptimistic(); });
    socket.on("rateLimited", ({ event }: { event: string; scope: string }) => {
      // The server dropped this event (too fast) and will send no response. Surface
      // it and undo any optimistic UI so the sender doesn't see a false success.
      if (event === "summarize") { setToast("Slow down — try summarizing again in a moment."); setSummarizing(false); return; }
      if (event === "sendMessage") { setToast("You're sending too fast — that message wasn't sent."); dropLastOptimistic(); return; }
      setToast("You're doing that too fast — slow down a moment.");
    });
    socket.on("roomDeleted", () => router.push("/lobby"));
    socket.on("kicked", () => router.push("/lobby"));
    // The room is at its member limit and we aren't a member. The server won't
    // let this socket in; cover the room with a plain notice rather than
    // showing an open-looking room behind a toast for two seconds.
    socket.on("roomFull", ({ message }: { message?: string }) => {
      setRoomFullMsg(message ?? "This room is full.");
    });
    socket.on("inviteSent", ({ targetUsername }: { targetUsername?: string }) => {
      if (targetUsername) setInviteStatus(p => ({ ...p, [targetUsername]: "sent" }));
    });
    socket.on("inviteError", ({ targetUsername, message }: { targetUsername?: string; message: string }) => {
      if (targetUsername) setInviteStatus(p => ({ ...p, [targetUsername]: "error" }));
      setToast(message);
    });
    socket.on("channelsUpdated", () => setChannelRefresh(v => v + 1));
    // Polls are a group-room feature. The server no longer suggests them in
    // matches, but an old event or a crafted one shouldn't pop a banner there.
    socket.on("pollSuggested", (s: { question: string; options: string[] }) => { if (!isMatchRoomName(roomId)) setPollSuggestion(s); });
    socket.on("pollCreated", (poll: Poll) => setActivePolls(prev => [poll, ...prev]));
    socket.on("pollUpdated", (poll: Poll) => setActivePolls(prev =>
      poll.closedAt ? prev.filter(p => p.id !== poll.id) : prev.map(p => p.id === poll.id ? poll : p)
    ));
    socket.on("claimStaked", ({ claimId, messageId, status, claimantId, challengeCount }: { claimId: string; messageId: string; status: ClaimInfo["status"]; claimantId: string; challengeCount: number }) => {
      setClaims(prev => ({ ...prev, [messageId]: { id: claimId, messageId, claimantId, status, challengeCount } }));
    });
    socket.on("claimVerdict", ({ claimId, messageId, status, reasoning, claimantId, challengeCount, score, relevance, evidence, logic, impact }: { claimId: string; messageId: string; status: ClaimInfo["status"]; reasoning: string; claimantId: string; challengeCount: number; score?: number; relevance?: number; evidence?: number; logic?: number; impact?: number }) => {
      setClaims(prev => ({ ...prev, [messageId]: { id: claimId, messageId, claimantId, status, reasoning, challengeCount, score, relevance, evidence, logic, impact } }));
      // A live verdict in a Rapid round: stamp it, and remember it — the bar
      // update it triggers follows within a moment, and is credited to it.
      if (isRapidMatchRef.current && status !== "PENDING") {
        const key = ++momentKey.current;
        setFreshVerdicts(prev => ({ ...prev, [messageId]: { status, key } }));
        setTimeout(() => setFreshVerdicts(prev => {
          if (prev[messageId]?.key !== key) return prev;
          const next = { ...prev }; delete next[messageId]; return next;
        }), 1700);
        lastVerdictRef.current = { messageId, claimantId, at: Date.now() };
        playStamp(status);
      }
    });
    socket.on("credibilityUpdate", (score: CredScore) => {
      setCredibilityScores(prev => ({ ...prev, [score.userId]: score }));
    });
    socket.on("positionUpdate", (entry: UserPositionEntry & { channelId?: string }) => {
      if (entry.channelId) {
        setChannelPositions(prev => ({
          ...prev,
          [entry.channelId!]: { ...(prev[entry.channelId!] ?? {}), [entry.userId]: entry },
        }));
      } else {
        setPositions(prev => ({ ...prev, [entry.userId]: entry }));
        if (entry.userId === userId) setMyPosition(entry.position);
      }
    });
    socket.on("debatePositions", (entries: UserPositionEntry[]) => {
      const map: Record<string, UserPositionEntry> = {};
      entries.forEach(e => { map[e.userId] = e; });
      setPositions(prev => ({ ...prev, ...map }));
      const mine = entries.find(e => e.userId === userId);
      if (mine) setMyPosition(mine.position);
    });
    // Someone lost their seat in a fishbowl: their side goes with it. The
    // position events above only ever add, so this one removes.
    socket.on("positionCleared", ({ userId: uid, channelIds }: { userId: string; channelIds?: string[] }) => {
      setPositions(prev => { if (!prev[uid]) return prev; const next = { ...prev }; delete next[uid]; return next; });
      setChannelPositions(prev => {
        let changed = false;
        const next = { ...prev };
        for (const ch of channelIds ?? []) {
          if (next[ch]?.[uid]) { next[ch] = { ...next[ch] }; delete next[ch][uid]; changed = true; }
        }
        return changed ? next : prev;
      });
      if (uid === userIdRef.current) setMyPosition(null);
    });
    socket.on("debateTurnUpdate", (turn: DebateTurnState & { channelId?: string }) => {
      // Turn state is per-channel now. Ignore any update that isn't for the channel
      // currently open (defensive against in-flight updates during a channel switch).
      if (turn.channelId && activeChannelRef.current && turn.channelId !== activeChannelRef.current.id) return;
      setDebateTurn(turn);
      setPassVote(null);
    });
    socket.on("passVoteUpdate", (v: { channelId?: string; side: string; voters: string[]; needed: number }) => {
      if (v.channelId && activeChannelRef.current && v.channelId !== activeChannelRef.current.id) return;
      setPassVote({ side: v.side, voters: v.voters, needed: v.needed });
    });
    socket.on("roomDefaultMode", ({ mode }: { roomId: string; mode: "open" | "structured" }) => setDefaultDebateMode(mode));
    socket.on("stancesUpdated", (newStances: string[]) => setStances(newStances));
    socket.on("channelPositions", ({ channelId, positions: entries }: { channelId: string; positions: UserPositionEntry[] }) => {
      const map: Record<string, UserPositionEntry> = {};
      entries.forEach(e => { map[e.userId] = e; });
      setChannelPositions(prev => ({ ...prev, [channelId]: map }));
    });
    socket.on("sidebarChannel", (ch: { id: string; name: string } | null) => {
      if (!ch) {
        setSidebarChannel(null);
        sidebarChannelRef.current = null;
        setSidebarMessages([]);
        return;
      }
      setSidebarChannel(ch);
      sidebarChannelRef.current = ch;
      // Use joinSidebar (not joinChannel) so we don't leave the main channel or overwrite messages via history
      socket.emit("joinSidebar", { channelId: ch.id });
      api(`${SERVER}/api/channels/${ch.id}/messages`)
        .then(r => r.json())
        .then((msgs: ChatMessage[]) => setSidebarMessages(msgs.filter((m: ChatMessage) => m.type === "human")))
        .catch(() => {});
    });
    socket.on("roomMembers", (members: { userId: string; username: string; role?: string }[]) => setOnlineMembers(members));
    socket.on("fishbowlRole", (role: "PARTICIPANT" | "SPECTATOR") => setMyFishbowlRole(role));
    socket.on("seatRequest", ({ userId: reqUserId, username: reqUsername }: { userId: string; username: string }) => {
      setSeatRequests(prev => prev.some(r => r.userId === reqUserId) ? prev : [...prev, { userId: reqUserId, username: reqUsername }]);
    });
    socket.on("roomMeta", (meta: RoomMeta & { stances?: string[]; isFishbowl?: boolean; fishbowlSeats?: number | null; spectatorChatChannelId?: string | null; moderatorIds?: string[]; mutedUserIds?: string[]; slowModeSeconds?: number; isLocked?: boolean; myMuteUntil?: number | null }) => {
      // Merge, not replace: the room-settings PATCH re-broadcasts roomMeta WITHOUT
      // the runtime-only moderation fields (slow mode / lock / mods / mutes aren't
      // Prisma columns), so a full replace would silently wipe them. Preserve prior
      // values for whatever the payload omits, and only touch moderation state when
      // it's actually present.
      setRoomMeta(prev => ({ ...(prev ?? {}), ...meta } as any));
      if (meta.stances && meta.stances.length > 0) setStances(meta.stances);
      if (meta.moderatorIds !== undefined) setModeratorIds(meta.moderatorIds);
      if (meta.mutedUserIds !== undefined) setMutedUserIds(meta.mutedUserIds);
      if (meta.myMuteUntil !== undefined) setMyMuteUntil(meta.myMuteUntil);
      if (meta.spectatorChatChannelId && meta.spectatorChatChannelId !== spectatorChatChannelRef.current) {
        setSpectatorChatChannelId(meta.spectatorChatChannelId);
        spectatorChatChannelRef.current = meta.spectatorChatChannelId;
        socket.emit("joinSidebar", { channelId: meta.spectatorChatChannelId });
        api(`${SERVER}/api/channels/${meta.spectatorChatChannelId}/messages`)
          .then(r => r.json())
          .then((msgs: ChatMessage[]) => setSpectatorChatMessages(msgs.filter((m: ChatMessage) => m.type === "human")))
          .catch(() => {});
      }
    });
    socket.on("aiStreamStart", ({ tempId, sarcasm, isMention }: { tempId: string; sarcasm: boolean; isMention?: boolean }) => {
      setStreamingMsgs((prev) => new Map(prev).set(tempId, { text: "", sarcasm, isMention }));
    });
    socket.on("aiStreamChunk", ({ tempId, chunk }: { tempId: string; chunk: string }) => {
      setStreamingMsgs((prev) => {
        const entry = prev.get(tempId);
        if (!entry) return prev;
        return new Map(prev).set(tempId, { ...entry, text: entry.text + chunk });
      });
    });
    socket.on("aiStreamEnd", ({ tempId, message }: { tempId: string; message: ChatMessage }) => {
      setStreamingMsgs((prev) => { const next = new Map(prev); next.delete(tempId); return next; });
      setMessages((prev) => [...prev, message]);
    });

    // "is typing…" expires on its own: if the typist's stopTyping never arrives
    // (they closed the tab, lost signal, or left the channel), the indicator
    // used to stay up for the rest of the session.
    const clearTyping = (uid: string) => {
      const t = typingTimers.get(uid);
      if (t) { clearTimeout(t); typingTimers.delete(uid); }
      setTypingUsers((prev) => { if (!prev.has(uid)) return prev; const next = new Map(prev); next.delete(uid); return next; });
    };
    socket.on("userTyping", ({ userId: uid, username: uname }: { userId: string; username: string }) => {
      setTypingUsers((prev) => new Map(prev).set(uid, uname));
      const t = typingTimers.get(uid);
      if (t) clearTimeout(t);
      typingTimers.set(uid, setTimeout(() => clearTyping(uid), TYPING_TTL_MS));
    });
    socket.on("userStopTyping", ({ userId: uid }: { userId: string }) => clearTyping(uid));
    // Backfill membership for users who entered this room before RoomMember existed.
    // Skip for spectators so watching stays read-only and doesn't add them as a member.
    const spectating = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("spectate") === "1";
    if (userId && !roomId.startsWith("dm-") && !spectating) {
      // Send the password this session already cleared at /auth — the join
      // endpoint now gates private rooms, so the backfill has to prove access
      // the same way the socket does.
      api(`${SERVER}/api/rooms/${roomId}/join`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, password: sessionStorage.getItem(`room-pw:${roomId}`) ?? undefined }),
      }).catch(() => {});
    }

    socket.on("history", (history: ChatMessage[]) => {
      setMessages(history);
    });

    socket.on("channelHistory", ({ channelId, messages: history }: { channelId: string; messages: ChatMessage[] }) => {
      if (activeChannelRef.current?.id !== channelId) return;
      setMessages(history);
    });

    // Live verdict — pushed to the whole room when a match completes (spectators + players)
    socket.on("matchComplete", (data: any) => {
      if (data?.isTeam) {
        setMatchResult({ ...data, winner: "human", verdict: data.verdict ?? "", scoreImpact: 0, botId: "", isCompetitive: true });
      } else {
        setMatchResult({
          winner: data.winnerId === userId ? "human" : "bot",
          verdict: data.verdict ?? "", scoreImpact: 0, botId: "", isCompetitive: true,
          winnerId: data.winnerId, challengerId: data.challengerId, challengedId: data.challengedId,
          challengerEloChange: data.challengerEloChange, challengedEloChange: data.challengedEloChange,
          challengerEloAfter: data.challengerEloAfter, challengedEloAfter: data.challengedEloAfter,
          moments: Array.isArray(data.moments) ? data.moments : [],
        });
        // The round just ended live, in front of whoever is here: a moment
        // gets its sting. (Not on reload — that path sets the result quietly.)
        if (isRapidMatchRef.current && Array.isArray(data.moments) && data.moments.length) playMoment();
      }
      setRapidScoring(false);
      setMatchState("ended");
    });

    // Rapid Fire round discarded — too little said, or the bar was dead level.
    socket.on("rapidRoundVoided", (data: { reason?: string }) => {
      setVoidedReason(data?.reason ?? "The round ended with no result.");
      setRapidScoring(false);
      setMatchState("ended");
    });

    // You've both moved on; the last arguments are still being judged.
    socket.on("rapidSettling", () => {
      setRapidScoring(true);
      setMatchState("judging");
    });

    // Ending on the bar takes both of you. One press is only an offer.
    socket.on("rapidMoveOnOffered", (d: { by?: string }) => {
      if (d?.by === userIdRef.current) setMoveOnMine(true);
      else setMoveOnTheirs(true);
    });
    socket.on("rapidMoveOnWithdrawn", (d: { by?: string }) => {
      if (d?.by === userIdRef.current) setMoveOnMine(false);
      else setMoveOnTheirs(false);
    });
    // Full current state, replayed by the server on (re)join. Component state is
    // lost on remount but the offer isn't, so without this a remounted client
    // shows no pending offer and can be moved-on-with by a vote it never saw.
    // Authoritative, so it SETS both flags rather than OR-ing them.
    socket.on("rapidMoveOnState", (d: { voters?: string[] }) => {
      const voters = d?.voters ?? [];
      setMoveOnMine(voters.includes(userIdRef.current));
      setMoveOnTheirs(voters.some((v) => v !== userIdRef.current));
    });

    socket.on("message", (msg: ChatMessage) => {
      // Route spectator chat messages
      if (msg.channelId && msg.channelId === spectatorChatChannelRef.current) {
        setSpectatorChatMessages(prev => {
          const tempIdx = prev.findIndex(m => m.id.startsWith("temp-") && m.content === msg.content && m.userId === msg.userId);
          if (tempIdx !== -1) { const next = [...prev]; next[tempIdx] = msg; return next; }
          return [...prev, msg];
        });
        return;
      }
      // Route sidebar messages to split-pane state only when sidebar isn't the active main channel
      const isSidebarMsg = msg.channelId && msg.channelId === sidebarChannelRef.current?.id;
      const sidebarIsMainView = sidebarChannelRef.current?.id && sidebarChannelRef.current.id === activeChannelRef.current?.id;
      if (isSidebarMsg && !sidebarIsMainView) {
        setSidebarMessages(prev => {
          const tempIdx = prev.findIndex(m => m.id.startsWith("temp-") && m.content === msg.content && m.userId === msg.userId);
          if (tempIdx !== -1) { const next = [...prev]; next[tempIdx] = msg; return next; }
          return [...prev, msg];
        });
        return;
      }
      setMessages((prev) => {
        // Replace optimistic temp message from same user with matching content
        const tempIdx = prev.findIndex(
          (m) => m.id.startsWith("temp-") && m.content === msg.content && m.userId === msg.userId
        );
        if (tempIdx !== -1) {
          const next = [...prev];
          next[tempIdx] = msg;
          return next;
        }
        return [...prev, msg];
      });
    });

    socket.on("reactionsUpdate", ({ messageId, reactions }: { messageId: string; reactions: import("@/lib/types").Reaction[] }) => {
      setMessages(prev => prev.map(m => m.id === messageId ? { ...m, reactions } : m));
    });

    socket.on("messageEdited", ({ messageId, content, editedAt }: { messageId: string; content: string; editedAt: string }) => {
      setMessages(prev => prev.map(m => m.id === messageId ? { ...m, content, editedAt } : m));
    });

    socket.on("messageDeleted", ({ messageId }: { messageId: string }) => {
      setMessages(prev => prev.map(m => m.id === messageId ? { ...m, type: "deleted" as const, content: "", deletedAt: new Date().toISOString() } : m));
    });

    // ── Moderation events ──
    // Roll back the last optimistic send when the server rejects a post (mute / lock
    // / slow mode). The composer is normally disabled in these states, so this only
    // fires on a race.
    const dropLastOptimistic = () => {
      setMessages(prev => {
        for (let i = prev.length - 1; i >= 0; i--) {
          const id = prev[i].id;
          if (typeof id === "string" && id.startsWith("temp-")) return prev.filter((_, j) => j !== i);
        }
        return prev;
      });
    };
    const fmtDur = (s: number) => s >= 3600 ? `${Math.round(s / 3600)}h` : s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`;

    socket.on("moderatorsUpdated", ({ moderatorIds: ids }: { roomId: string; moderatorIds: string[] }) => {
      setModeratorIds(prev => {
        const me = userIdRef.current;
        if (ids.includes(me) && !prev.includes(me)) setToast("You're now a moderator of this room.");
        else if (!ids.includes(me) && prev.includes(me)) setToast("You're no longer a moderator of this room.");
        return ids;
      });
    });
    socket.on("mutesUpdated", ({ mutedUserIds: ids }: { roomId: string; mutedUserIds: string[] }) => {
      setMutedUserIds(ids);
    });
    socket.on("slowModeUpdated", ({ seconds }: { roomId: string; seconds: number }) => {
      setRoomMeta(prev => prev ? ({ ...prev, slowModeSeconds: seconds } as any) : prev);
    });
    socket.on("roomLockUpdated", ({ locked }: { roomId: string; locked: boolean }) => {
      setRoomMeta(prev => prev ? ({ ...prev, isLocked: locked } as any) : prev);
    });
    socket.on("muted", ({ seconds }: { roomId: string; seconds: number }) => {
      // Rejected a send because I'm muted — refresh my expiry so the composer locks.
      setMyMuteUntil(seconds > 0 ? Date.now() + seconds * 1000 : 0);
      setNowTs(Date.now());
      setToast(seconds > 0 ? `You've been muted for ${fmtDur(seconds)}.` : "You've been muted by a moderator.");
      dropLastOptimistic();
    });
    // Proactive mute/unmute notice with my expiry, so the composer locks now and
    // auto-unlocks when a timed mute lapses (no reload needed).
    socket.on("youMuted", ({ roomId: evtRoom, until }: { roomId: string; until: number | null }) => {
      // youMuted targets ALL my sockets (not room-scoped), so a mute in another room
      // would otherwise disable my composer here. Ignore events for other rooms.
      if (evtRoom !== roomId) return;
      setMyMuteUntil(until);
      if (until === null) { setToast("A moderator lifted your mute."); return; }
      setNowTs(Date.now());
      const secs = until === 0 ? 0 : Math.max(1, Math.ceil((until - Date.now()) / 1000));
      setToast(secs > 0 ? `You've been muted for ${fmtDur(secs)}.` : "You've been muted by a moderator.");
    });
    socket.on("slowModeActive", ({ seconds }: { roomId: string; seconds: number }) => {
      setCooldownUntil(Date.now() + seconds * 1000);
      setNowTs(Date.now());
      dropLastOptimistic();
    });
    socket.on("roomLocked", () => {
      setToast("This room is locked — only moderators can post right now.");
      dropLastOptimistic();
    });

    return () => {
      socket.off("connect", rejoin);
      socket.off("history");
      socket.off("channelHistory");
      socket.off("message");
      socket.off("reactionsUpdate");
      socket.off("messageEdited");
      socket.off("messageDeleted");
      socket.off("connect_error", onConnectError);
      socket.off("error");
      typingTimers.forEach(clearTimeout);
      typingTimers.clear();
      socket.off("rateLimited");
      socket.off("roomDeleted");
      socket.off("kicked");
      socket.off("roomFull");
      socket.off("inviteSent");
      socket.off("inviteError");
      socket.off("pollSuggested");
      socket.off("pollCreated");
      socket.off("pollUpdated");
      socket.off("claimStaked");
      socket.off("claimVerdict");
      socket.off("credibilityUpdate");
      socket.off("positionUpdate");
      socket.off("debatePositions");
      socket.off("positionCleared");
      socket.off("debateTurnUpdate");
      socket.off("roomDefaultMode");
      socket.off("passVoteUpdate");
      socket.off("stancesUpdated");
      socket.off("channelPositions");
      socket.off("sidebarChannel");
      socket.off("roomMembers");
      socket.off("fishbowlRole");
      socket.off("seatRequest");
      socket.off("roomMeta");
      socket.off("aiStreamStart");
      socket.off("aiStreamChunk");
      socket.off("aiStreamEnd");
      socket.off("userTyping");
      socket.off("userStopTyping");
      socket.off("channelsUpdated");
      socket.off("matchComplete");
      socket.off("rapidRoundVoided");
      socket.off("rapidSettling");
      socket.off("rapidMoveOnOffered");
      socket.off("rapidMoveOnWithdrawn");
      socket.off("rapidMoveOnState");
      socket.off("moderatorsUpdated");
      socket.off("mutesUpdated");
      socket.off("slowModeUpdated");
      socket.off("roomLockUpdated");
      socket.off("muted");
      socket.off("youMuted");
      socket.off("slowModeActive");
      socket.off("roomLocked");
    };
  }, [status, roomId, userId, username]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, streamingMsgs]);

  // Auto-join first channel once authenticated (non-DM rooms)
  useEffect(() => {
    if (status !== "authenticated" || !userId || roomId.startsWith("dm-")) return;
    const SERVER = process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:3001";
    api(`${SERVER}/api/rooms/${roomId}/channels`)
      .then(r => r.json())
      .then(data => {
        // Apply room meta (proposition, stances) immediately from HTTP — no socket timing dep
        if (data.roomMeta) {
          // Merge, as the socket's roomMeta handler does: this can land after
          // the socket's, and replacing dropped what only the socket sends
          // (moderation state, a custom opponent's name).
          setRoomMeta(prev => (prev ? { ...prev, ...data.roomMeta } : data.roomMeta));
          if (Array.isArray(data.roomMeta.stances) && data.roomMeta.stances.length > 0) {
            setStances(data.roomMeta.stances);
          }
        }
        const channels: Channel[] = (data.channels ?? []).filter((c: Channel) => !c.isSubDebate && !c.isSidebar);
        // Read the ref, not state: this closure captured activeChannel at mount
        // (always null), so a channel picked before the fetch returned got
        // switched back to the first one.
        if (channels.length > 0 && !activeChannelRef.current) {
          selectChannel(channels[0]);
          setMobileView("chat"); // on mobile, go straight to the chat after auto-join
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, userId, roomId]);

  // Arena: parse win condition from room metadata
  type WinCondition =
    | { type: "exchanges"; limit: number }
    | { type: "time"; minutes: number }
    | { type: "proposition"; threshold: number }
    // Rapid Fire: nothing auto-ends the round. It runs until someone moves on,
    // and whoever leads the proposition bar takes it.
    | { type: "manual" };
  const winCondition: WinCondition = (() => {
    if (!(isBotRoom || isCompetitiveRoom) || !(roomMeta as any)?.matchConfig) return { type: "exchanges", limit: 10 };
    try { return JSON.parse((roomMeta as any).matchConfig) as WinCondition; }
    catch { return { type: "exchanges", limit: 10 }; }
  })();
  const parsedMatchConfig = (() => {
    if (!(isBotRoom || isCompetitiveRoom) || !(roomMeta as any)?.matchConfig) return null;
    try { return JSON.parse((roomMeta as any).matchConfig) as {
      topic?: string; stance?: "affirmative" | "negative"; botFirst?: boolean;
      isCompetitive?: boolean; challengerId?: string; challengedId?: string;
      challengerStance?: string; challengedStance?: string;
      isTeam?: boolean; teamSize?: number; teamA?: string[]; teamB?: string[];
      sideAStance?: "affirmative" | "negative"; sideBStance?: "affirmative" | "negative";
      isRapid?: boolean; categoryId?: string; tournamentId?: string;
    }; }
    catch { return null; }
  })();

  // Who is actually debating this match. Anyone else watches — whatever the
  // URL says. Spectating used to be decided by ?spectate=1 alone, so someone
  // who arrived by a link or the back button without it was treated as a
  // player: an open composer, a move-on button, and a "You Lost" result screen
  // showing the opponent's rating change as theirs.
  const matchParticipants: string[] = parsedMatchConfig
    ? (parsedMatchConfig.isTeam
        ? [...(parsedMatchConfig.teamA ?? []), ...(parsedMatchConfig.teamB ?? [])]
        : [parsedMatchConfig.challengerId, parsedMatchConfig.challengedId].filter((x): x is string => !!x))
    : [];
  useEffect(() => {
    if (isCompetitiveRoom && userId && matchParticipants.length && !matchParticipants.includes(userId)) setIsSpectator(true);
    // A Training Grounds match belongs to whoever started it. Anyone else who
    // opens its link watches; the server already refuses their messages and
    // their Forfeit, which they were shown anyway.
    if (isBotRoom && userId && roomMeta?.creatorId && roomMeta.creatorId !== userId) setIsSpectator(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCompetitiveRoom, isBotRoom, userId, (roomMeta as any)?.matchConfig, roomMeta?.creatorId]);
  const isTeamMatch = !!parsedMatchConfig?.isTeam;
  const isRapidMatch = !!parsedMatchConfig?.isRapid;
  const isRapidMatchRef = useRef(false);
  isRapidMatchRef.current = isRapidMatch;
  const challengerIdRef = useRef<string | null>(null);
  challengerIdRef.current = parsedMatchConfig?.challengerId ?? null;
  // A bracket match: unranked, and its way back is the bracket, not Battle Grounds.
  const tournamentHref = roomId.startsWith("trn-")
    ? (parsedMatchConfig?.tournamentId ? `/tournaments/${parsedMatchConfig.tournamentId}` : "/tournaments")
    : null;
  const myTeamSide: "A" | "B" | null = (() => {
    if (!isTeamMatch || !parsedMatchConfig || !userId) return null;
    if (parsedMatchConfig.teamA?.includes(userId)) return "A";
    if (parsedMatchConfig.teamB?.includes(userId)) return "B";
    return null;
  })();
  const myStanceInMatch: string | null = (() => {
    if (!isCompetitiveRoom || !parsedMatchConfig || !userId) return null;
    if (isTeamMatch) {
      if (myTeamSide === "A") return parsedMatchConfig.sideAStance ?? null;
      if (myTeamSide === "B") return parsedMatchConfig.sideBStance ?? null;
      return null;
    }
    if (parsedMatchConfig.challengerId === userId) return parsedMatchConfig.challengerStance ?? null;
    if (parsedMatchConfig.challengedId === userId) return parsedMatchConfig.challengedStance ?? null;
    return null;
  })();
  const matchTopic: string | null = parsedMatchConfig?.topic ?? null;
  const matchStance: "affirmative" | "negative" | null = parsedMatchConfig?.stance ?? null;
  const matchBotFirst: boolean = parsedMatchConfig?.botFirst ?? false;

  // Arena: derive human turn count from message list
  const myTurnCount = (isBotRoom || isCompetitiveRoom)
    ? messages.filter((m) => (m as any).userId === userId).length
    : 0;
  // Team matches count exchanges across both teams, not per-user
  const matchExchangeCount = isTeamMatch
    ? messages.filter((m) => (m as any).userId).length
    : myTurnCount;

  // Exchanges completion: a human-vs-human match only ends once BOTH sides have
  // posted at least `limit` messages, so it can't end while one party is still a
  // response behind. Bot rooms keep the local count (the bot auto-replies, so
  // sides stay balanced).
  const exchangesLimitReached = (limit: number): boolean => {
    const countFor = (ids?: string[]) =>
      ids && ids.length
        ? messages.filter((m) => ids.includes((m as any).userId)).length
        : 0;
    if (isTeamMatch && parsedMatchConfig) {
      return Math.min(countFor(parsedMatchConfig.teamA), countFor(parsedMatchConfig.teamB)) >= limit;
    }
    if (isCompetitiveRoom && parsedMatchConfig?.challengerId && parsedMatchConfig?.challengedId) {
      const c = countFor([parsedMatchConfig.challengerId]);
      const d = countFor([parsedMatchConfig.challengedId]);
      return Math.min(c, d) >= limit;
    }
    return myTurnCount >= limit; // bot rooms
  };


  // A judged match (Arena, Battle Grounds, bracket, team) that the judge
  // couldn't decide — the model failed and there were no scored claims to fall
  // back on.
  // Nothing was recorded; the player retries from a banner. While this is set
  // the auto-judge triggers below stand down — the clock one would otherwise
  // re-fire every second.
  const [judgeError, setJudgeError] = useState<string | null>(null);

  // Arena: the server settled a match this page left open (the abandoned-match
  // sweep). Show the result rather than a room that still looks live.
  useEffect(() => {
    if (!isBotRoom) return;
    const socket = getSocket();
    const onSettled = (data: any) => {
      if (!data?.winner) return;
      setMatchResult(data);
      setMatchState("ended");
      setJudgeError(null);
    };
    socket.on("arenaSettled", onSettled);
    return () => { socket.off("arenaSettled", onSettled); };
  }, [isBotRoom]);

  // Arena: load existing match result on mount (handles page reload after match ends)
  useEffect(() => {
    if (!isBotRoom || !userId) return;
    api(`${SERVER}/api/arena-result/${encodeURIComponent(roomId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.winner) {
          setMatchResult(data);
          setMatchState("ended");
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBotRoom, userId]);

  // Competitive: load existing match result on mount (handles page reload after match ends)
  useEffect(() => {
    if (!isCompetitiveRoom || !userId) return;
    api(`${SERVER}/api/competitive/match/${encodeURIComponent(roomId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        // A voided round (too little said, dead level, or left early) used to
        // reload looking live — typeable, with a "Move on" that did nothing.
        if (data?.status === "void") {
          setVoidedReason("This round was voided — no result, no rating change.");
          setMatchState("ended");
          return;
        }
        // Reloaded while both sides' "move on" is being scored.
        if (data?.status === "closing") {
          setRapidScoring(true);
          setMatchState("judging");
          return;
        }
        if (data?.status === "complete" && data?.winnerId) {
          setMatchResult({
            winner: data.winnerId === userId ? "human" : "bot",
            verdict: data.verdict ?? "",
            scoreImpact: 0,
            botId: "",
            isCompetitive: true,
            winnerId: data.winnerId,
            challengerId: data.challengerId,
            challengedId: data.challengedId,
            challengerEloChange: data.challengerEloAfter - (data.challengerEloBefore ?? 1200),
            challengedEloChange: data.challengedEloAfter - (data.challengedEloBefore ?? 1200),
            challengerEloAfter: data.challengerEloAfter,
            challengedEloAfter: data.challengedEloAfter,
            moments: (() => { try { const v = typeof data.moments === "string" ? JSON.parse(data.moments) : data.moments; return Array.isArray(v) ? v : []; } catch { return []; } })(),
          });
          setMatchState("ended");
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCompetitiveRoom, userId]);

  // Team: load existing match result on mount (handles page reload after match ends)
  useEffect(() => {
    if (!isTeamMatch || !userId) return;
    api(`${SERVER}/api/team/match/${encodeURIComponent(roomId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.status === "complete" && data?.winningSide) {
          setMatchResult({ ...data, winner: "human", verdict: data.verdict ?? "", scoreImpact: 0, botId: "", isCompetitive: true });
          setMatchState("ended");
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTeamMatch, userId]);

  // Arena: exchanges — auto-trigger when limit reached
  useEffect(() => {
    if (!(isBotRoom || isCompetitiveRoom) || matchState !== "active" || winCondition.type !== "exchanges" || judgeError) return;
    if (exchangesLimitReached(winCondition.limit)) triggerJudge(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, matchExchangeCount, matchState, isBotRoom, isCompetitiveRoom, winCondition.type, (winCondition as any).limit, judgeError]);

  // Arena: time — countdown and auto-trigger when expired
  useEffect(() => {
    if (!(isBotRoom || isCompetitiveRoom) || matchState !== "active" || winCondition.type !== "time" || !roomMeta || judgeError) return;
    const startMs = new Date((roomMeta as any).createdAt ?? Date.now()).getTime();
    const durationMs = (winCondition as { type: "time"; minutes: number }).minutes * 60 * 1000;
    const endMs = startMs + durationMs;
    function tick() {
      const remaining = Math.max(0, Math.ceil((endMs - Date.now()) / 1000));
      setTimeLeft(remaining);
      if (remaining === 0 && matchState === "active") triggerJudge(false);
    }
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBotRoom, matchState, winCondition.type, (winCondition as any).minutes, (roomMeta as any)?.createdAt, judgeError]);

  // Arena (bot rooms): proposition — score after each message, trigger when threshold crossed.
  // Competitive rooms have no bot, so /api/arena-score returns a constant 50 for them; they
  // drive their proposition threshold off the sharpened proposition bar instead (effect below).
  useEffect(() => {
    if (!isBotRoom || matchState !== "active" || winCondition.type !== "proposition" || judgeError) return;
    if (messages.length <= lastScoredLenRef.current || messages.length < 2) return;
    lastScoredLenRef.current = messages.length;
    const threshold = (winCondition as { type: "proposition"; threshold: number }).threshold;
    api(`${SERVER}/api/arena-score`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomName: roomId }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.score === undefined || matchState !== "active") return;
        const score = Math.max(0, Math.min(100, Number(data.score)));
        setPropositionScore(score);
        if (score >= threshold) triggerJudge(false, "human");
        else if (score <= 100 - threshold) triggerJudge(false, "bot");
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, isBotRoom, matchState, winCondition.type, (winCondition as any).threshold]);

  // Competitive: track the live proposition bar so it's visible to all parties
  // regardless of win condition.
  useEffect(() => {
    if (!isCompetitiveRoom) return;
    let active = true;
    api(`${SERVER}/api/proposition/${roomId}`)
      .then((r) => r.json())
      .then((d) => {
        if (!active || !d?.proposition) return;
        setPropLabels({ a: d.proposition.labelA, b: d.proposition.labelB });
        setPropPriceA(d.proposition.priceA);
        lastPriceRef.current = d.proposition.priceA;
      })
      .catch(() => {});
    const socket = getSocket();
    const onUpdate = (x: { roomName: string; priceA: number }) => {
      if (x.roomName !== roomId) return;
      const prev = lastPriceRef.current;
      lastPriceRef.current = x.priceA;
      setPropPriceA(x.priceA);
      // A swing: the bar moving SWING_MIN or more in one update. Credited to
      // the reply whose verdict just landed, if one did (the update follows it).
      if (!isRapidMatchRef.current || prev == null) return;
      const deltaA = x.priceA - prev;
      if (Math.abs(deltaA) < SWING_MIN) return;
      const v = lastVerdictRef.current;
      const recent = v && Date.now() - v.at < 6000 ? v : null;
      const challengerId = challengerIdRef.current;
      const key = ++momentKey.current;
      setSwing({ messageId: recent?.messageId ?? null, deltaA, authorIsA: recent ? recent.claimantId === challengerId : null, key });
      setTimeout(() => setSwing(s => (s?.key === key ? null : s)), 1900);
      playSwing(Math.abs(deltaA) >= SWING_BIG);
    };
    const onSettled = (x: { roomName: string; priceA: number }) => { if (x.roomName === roomId) setPropPriceA(x.priceA); };
    socket.on("propositionUpdate", onUpdate);
    socket.on("propositionSettled", onSettled);
    return () => { active = false; socket.off("propositionUpdate", onUpdate); socket.off("propositionSettled", onSettled); };
  }, [isCompetitiveRoom, roomId]);

  // Verdicts already given. Group rooms load these per channel in
  // selectChannel, but a match has no channels, so a refreshed round showed
  // every message unjudged. Live verdicts that land meanwhile win.
  useEffect(() => {
    if (!isCompetitiveRoom || status !== "authenticated") return;
    api(`${SERVER}/api/rooms/${encodeURIComponent(roomId)}/claims`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: (ClaimInfo & { reasoning?: string })[]) => {
        if (!Array.isArray(rows)) return;
        const loaded: Record<string, ClaimInfo> = {};
        for (const c of rows) {
          loaded[c.messageId] = {
            id: c.id, messageId: c.messageId, claimantId: c.claimantId, status: c.status,
            reasoning: c.reasoning ?? undefined, challengeCount: c.challengeCount ?? 0,
            score: c.score ?? undefined, relevance: c.relevance ?? undefined,
            evidence: c.evidence ?? undefined, logic: c.logic ?? undefined, impact: c.impact ?? undefined,
          };
        }
        setClaims((prev) => ({ ...loaded, ...prev }));
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCompetitiveRoom, roomId, status]);

  // Competitive proposition win: end the match when the proposition bar crosses the
  // threshold — the same value that's displayed, so what you see is what ends the match.
  // Guarded on messages.length >= 2 so a fresh 50/50 bar can't self-resolve on mount.
  useEffect(() => {
    if (!isCompetitiveRoom || isSpectator || matchState !== "active" || winCondition.type !== "proposition") return;
    if (messages.length < 2) return;
    const threshold = (winCondition as { type: "proposition"; threshold: number }).threshold;
    const pct = propPriceA * 100;
    if (pct >= threshold || pct <= 100 - threshold) triggerJudge(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propPriceA, messages.length, isCompetitiveRoom, isSpectator, matchState, winCondition.type, (winCondition as any).threshold]);

  // Rapid Fire: OFFER to end on the bar. It takes both of you — pressing this
  // once settles nothing, which is the point: a round you could end alone would
  // be a round you could win by leaving the moment you were ahead. To get out
  // unilaterally you leave, and leaving forfeits.
  //
  // Deliberately does NOT set "judging": nothing is being judged yet, and the
  // opponent may never agree. The server tells us when it's actually over.
  function moveOn() {
    if (isSpectator) return;
    if (moveOnMine) {
      getSocket().emit("rapidMoveOnCancel", { roomName: roomId });
      setMoveOnMine(false);                       // optimistic; server echoes
      return;
    }
    getSocket().emit("rapidMoveOn", { roomName: roomId });
    setMoveOnMine(true);
  }

  // A debater in a Rapid round that's still being argued. Leaving one forfeits.
  const inLiveRapid = isRapidMatch && !isSpectator && !!myStanceInMatch && matchState === "active";
  const inLiveRapidRef = useRef(false);
  useEffect(() => { inLiveRapidRef.current = inLiveRapid; }, [inLiveRapid]);

  useEffect(() => {
    const pending = pendingRapidLeave.get(roomId);
    if (pending) { clearTimeout(pending); pendingRapidLeave.delete(roomId); }
    return () => {
      if (!inLiveRapidRef.current) return;
      const room = roomId;
      pendingRapidLeave.set(room, setTimeout(() => {
        pendingRapidLeave.delete(room);
        getSocket().emit("rapidLeave", { roomName: room });
      }, 400));
    };
  }, [roomId]);

  function leaveRoom() {
    if (inLiveRapid) { setLeaveConfirmOpen(true); return; }
    router.push(isRapidMatch ? "/rapid" : tournamentHref ?? "/lobby");
  }

  function confirmLeaveRapid() {
    setLeaveConfirmOpen(false);
    inLiveRapidRef.current = false;          // sent here; don't send it again on unmount
    getSocket().emit("rapidLeave", { roomName: roomId });
    router.push("/rapid");
  }

  // ── Rapid: whose turn it is, and ending a round early ──────────────────────
  // Mirrors rapidTurn / rapidForceEndCheck on the server, which has the final
  // say; this only decides what to offer. FOR opens, then the two alternate.
  const rapidSides: RapidSide[] = (() => {
    const c = parsedMatchConfig;
    if (!isRapidMatch || !c?.challengerId || !c?.challengedId) return [];
    const stanceOf = (s?: string): RapidSide["stance"] => (s === "affirmative" ? "affirmative" : "negative");
    const both: RapidSide[] = [
      { id: c.challengerId, name: propLabels?.a ?? "Debater", stance: stanceOf(c.challengerStance) },
      { id: c.challengedId, name: propLabels?.b ?? "Debater", stance: stanceOf(c.challengedStance) },
    ];
    return both.sort((x, y) => (x.stance === "affirmative" ? -1 : 0) - (y.stance === "affirmative" ? -1 : 0));
  })();
  const rapidOpponent = rapidSides.find((s) => s.id !== userId) ?? null;
  const rapidTurn = (() => {
    if (rapidSides.length !== 2) return null;
    const ids = rapidSides.map((s) => s.id);
    const said = messages.filter((m) => m.userId && ids.includes(m.userId) && m.type !== "deleted" && !m.deletedAt);
    const last = said[said.length - 1];
    const turnOf = last ? ids.find((id) => id !== last.userId)! : rapidSides[0].id;
    const lastAt = new Date(last?.createdAt ?? (roomMeta as any)?.createdAt ?? Date.now()).getTime();
    const count = (id: string) => said.filter((m) => m.userId === id).length;
    return { turnOf, lastAt, count };
  })();
  const myRapidTurn = !!rapidTurn && rapidTurn.turnOf === userId;

  const [forceEnds, setForceEnds] = useState<{ remaining: number; limit: number; quietMs: number } | null>(null);
  const [forceConfirmOpen, setForceConfirmOpen] = useState(false);
  const [rapidClock, setRapidClock] = useState(() => Date.now());
  const loadForceEnds = () => {
    api(`${SERVER}/api/rapid/force-ends`).then((r) => (r.ok ? r.json() : null)).then((d) => { if (d) setForceEnds(d); }).catch(() => {});
  };
  useEffect(() => {
    if (!inLiveRapid) return;
    loadForceEnds();
    // "Gone quiet" is a matter of time passing, not of anything arriving.
    const id = setInterval(() => setRapidClock(Date.now()), 5000);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inLiveRapid]);

  const rapidQuiet = !!rapidTurn && !!rapidOpponent && rapidTurn.turnOf === rapidOpponent.id
    && rapidClock - rapidTurn.lastAt >= (forceEnds?.quietMs ?? 120_000);
  const rapidFloorMet = !!rapidTurn && !!rapidOpponent
    && rapidTurn.count(userId) >= RAPID_FLOOR && rapidTurn.count(rapidOpponent.id) >= RAPID_FLOOR;
  // Offered once it could apply: they've gone quiet, or you've both made the
  // floor and they've answered your last point. Shown but disabled when the
  // day's early endings are spent, so the limit is visible rather than mysterious.
  const showForceEnd = inLiveRapid && (rapidQuiet || (rapidFloorMet && myRapidTurn));
  const forceEndSpent = !rapidQuiet && (forceEnds?.remaining ?? 1) <= 0;

  function confirmForceEnd() {
    setForceConfirmOpen(false);
    getSocket().emit("rapidForceEnd", { roomName: roomId });
    setTimeout(loadForceEnds, 1500);
  }

  // The claim's category, for the post header.
  const [categoryLabel, setCategoryLabel] = useState<string | null>(null);
  useEffect(() => {
    const cat = parsedMatchConfig?.categoryId;
    if (!isRapidMatch || !cat) return;
    api(`${SERVER}/api/topics`).then((r) => r.json())
      .then((d: { id: string; label: string }[]) => setCategoryLabel(Array.isArray(d) ? d.find((c) => c.id === cat)?.label ?? null : null))
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRapidMatch, parsedMatchConfig?.categoryId]);

  async function triggerJudge(forfeit: boolean, forcedWinner?: "human" | "bot") {
    if (isSpectator) return; // spectators never drive match completion
    setMatchState("judging");
    try {
      if (isTeamMatch) {
        const res = await api(`${SERVER}/api/team/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomName: roomId, forfeitUserId: forfeit ? userId : undefined }),
        });
        if (res.ok) {
          const data = await res.json();
          setJudgeError(null);
          setMatchResult({ ...data, isCompetitive: true, isTeam: true });
          setMatchState("ended");
        } else {
          const body = await res.json().catch(() => ({}));
          setJudgeError(body?.error ?? "The match couldn't be judged — try again in a moment.");
          setMatchState("active");
        }
      } else if (isCompetitiveRoom) {
        const res = await api(`${SERVER}/api/competitive/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomName: roomId, forcedWinner: forfeit ? parsedMatchConfig?.challengerId === userId ? parsedMatchConfig?.challengedId : parsedMatchConfig?.challengerId : undefined }),
        });
        if (res.ok) {
          const data = await res.json();
          setJudgeError(null);
          setMatchResult({ ...data, isCompetitive: true });
          setMatchState("ended");
        } else {
          const body = await res.json().catch(() => ({}));
          setJudgeError(body?.error ?? "The match couldn't be judged — try again in a moment.");
          setMatchState("active");
        }
      } else {
        const res = await api(`${SERVER}/api/arena-judge`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomName: roomId, userId, forfeit, forcedWinner }),
        });
        if (res.ok) {
          const data = await res.json();
          setJudgeError(null);
          setMatchResult(data);
          setMatchState("ended");
        } else {
          // Nothing was recorded. Say so, instead of silently reopening a
          // match the player thought was over.
          const body = await res.json().catch(() => ({}));
          setJudgeError(body?.error ?? "The judge couldn't reach a decision — try again in a moment.");
          setMatchState("active");
        }
      }
    } catch {
      setMatchState("active");
    }
  }

  function emitTyping() {
    getSocket().emit("typing", { roomId });
  }

  function emitStopTyping() {
    getSocket().emit("stopTyping", { roomId });
  }

  function selectChannel(channel: Channel) {
    activeChannelRef.current = channel;
    setActiveChannel(channel);
    // Each channel has its own debate mode/turn — clear until this channel's arrives.
    setDebateTurn(null);
    setPassVote(null);
    setMessages([]);
    setActivePolls([]);
    setPollSuggestion(null);
    setClaims({});
    // Always clear sidebar state on channel switch; joinChannel will restore it if a sidebar exists
    setSidebarChannel(null);
    sidebarChannelRef.current = null;
    setSidebarMessages([]);
    setSidebarOpen(false);
    // Each response is applied only if this channel is still the one open:
    // switch quickly and a slower reply from the previous channel used to land
    // last, putting its messages, polls and claims under the new channel.
    const stillOpen = () => activeChannelRef.current?.id === channel.id;
    api(`${SERVER}/api/channels/${channel.id}/claims`)
      .then(r => r.json())
      .then(({ claims: claimsArr, credScores }: { claims: (ClaimInfo & { verdict?: string })[]; credScores: Record<string, CredScore> }) => {
        if (!stillOpen() || !Array.isArray(claimsArr)) return;
        const claimsMap: Record<string, ClaimInfo> = {};
        claimsArr.forEach(c => { claimsMap[c.messageId] = { id: c.id, messageId: c.messageId, claimantId: c.claimantId, status: c.status, reasoning: c.verdict ?? undefined, challengeCount: c.challengeCount }; });
        setClaims(claimsMap);
        setCredibilityScores(prev => ({ ...prev, ...credScores }));
      })
      .catch(() => {});
    api(`${SERVER}/api/channels/${channel.id}/polls`)
      .then(r => r.json())
      .then((polls: Poll[]) => { if (stillOpen() && Array.isArray(polls)) setActivePolls(polls); })
      .catch(() => {});
    // Join the socket room for real-time messages
    const s = getSocket();
    s.emit("joinChannel", { channelId: channel.id });
    // Fetch history via HTTP — reliable regardless of socket timing
    api(`${SERVER}/api/channels/${channel.id}/messages`)
      .then(r => r.json())
      .then((msgs: ChatMessage[]) => { if (stillOpen() && Array.isArray(msgs)) setMessages(msgs); })
      .catch(() => {});
  }

  function createPoll(question: string, options: string[]) {
    getSocket().emit("createPoll", {
      roomId, channelId: activeChannel?.id ?? null, question, options, userId,
    });
    setPollSuggestion(null);
  }

  function votePoll(pollId: string, option: string) {
    getSocket().emit("votePoll", { pollId, userId, option });
  }

  function closePoll(pollId: string) {
    getSocket().emit("closePoll", { pollId, userId });
  }

  function stakeClaim(messageId: string) {
    const msg = messages.find(m => m.id === messageId);
    if (!msg) return;
    // Optimistic: show pending badge immediately before server responds
    setClaims(prev => ({
      ...prev,
      [messageId]: { id: `pending-${messageId}`, messageId, claimantId: userId, status: "PENDING", challengeCount: 0 },
    }));
    getSocket().emit("stakeClaim", {
      // The server stakes the message's own content; no text rides along.
      messageId, roomId, channelId: activeChannel?.id ?? null,
    });
    // Safety net: if no verdict ever comes back (rejected stake, dropped socket, a
    // failed evaluation), don't leave the badge stuck on "Checking…" forever —
    // clear the still-pending claim so it can be re-staked. A verdict that arrives
    // later re-adds the claim, so this only bites a genuine stall.
    setTimeout(() => {
      setClaims(prev => {
        if (prev[messageId]?.status !== "PENDING") return prev;
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    }, 15000);
  }

  function challengeClaim(claimId: string) {
    getSocket().emit("challengeClaim", {
      claimId, roomId, channelId: activeChannel?.id ?? null,
    });
  }

  function setDebatePosition(pos: string) {
    if (activeChannel?.isSubDebate) {
      setChannelPositions(prev => ({
        ...prev,
        [activeChannel.id]: { ...(prev[activeChannel.id] ?? {}), [userId]: { userId, username, position: pos } },
      }));
      getSocket().emit("setPosition", { roomId, channelId: activeChannel.id, position: pos });
    } else {
      setMyPosition(pos);
      setPositions(prev => ({ ...prev, [userId]: { userId, username, position: pos } }));
      setMyLastSwitchedAt(Date.now());
      getSocket().emit("setPosition", { roomId, position: pos });
    }
  }

  // Per-channel: flips the debate mode of just the channel you're viewing.
  function setDebateMode(mode: "open" | "structured") {
    // Optimistic update so the UI responds instantly. Open on the room's first
    // stance (custom or FOR); the server confirms the real cycle right after.
    const firstStance = stances[0] ?? "FOR";
    setDebateTurn(mode === "structured"
      ? { mode: "structured", currentSide: firstStance, currentSpeakerId: null, currentSpeakerName: null, turnNumber: 1 }
      : { mode: "open", currentSide: "FOR", currentSpeakerId: null, currentSpeakerName: null, turnNumber: 0 }
    );
    getSocket().emit("setDebateMode", { roomId, mode, channelId: activeChannel?.id });
  }

  // Room-level: sets the default that new channels inherit (owner/moderator).
  function setRoomDefaultMode(mode: "open" | "structured") {
    setDefaultDebateMode(mode);
    getSocket().emit("setRoomDefaultMode", { roomId, mode });
  }

  function claimFloor() {
    getSocket().emit("claimFloor", { roomId, channelId: activeChannel?.id });
  }

  function passTurn() {
    getSocket().emit("passTurn", { roomId, channelId: activeChannel?.id });
  }

  function kickUser(targetUserId: string) {
    const s = getSocket();
    s.emit("kick", { roomId, targetUserId });
  }

  function grantSeat(targetUserId: string) {
    getSocket().emit("grantSeat", { roomId, targetUserId });
    setSeatRequests(prev => prev.filter(r => r.userId !== targetUserId));
  }

  function revokeSeat(targetUserId: string) {
    getSocket().emit("revokeSeat", { roomId, targetUserId });
  }

  function requestSeat() {
    getSocket().emit("requestSeat", { roomId });
  }

  // ── Moderation actions ──
  function promoteModerator(targetUserId: string) {
    getSocket().emit("promoteModerator", { roomId, targetUserId });
  }
  function demoteModerator(targetUserId: string) {
    getSocket().emit("demoteModerator", { roomId, targetUserId });
  }
  function muteUser(targetUserId: string, minutes: number) {
    getSocket().emit("muteUser", { roomId, targetUserId, minutes });
  }
  function unmuteUser(targetUserId: string) {
    getSocket().emit("unmuteUser", { roomId, targetUserId });
  }
  function setSlowMode(seconds: number) {
    getSocket().emit("setSlowMode", { roomId, seconds });
  }
  function setRoomLock(locked: boolean) {
    getSocket().emit("setRoomLock", { roomId, locked });
  }

  async function deleteRoom() {
    const res = await api(`${SERVER}/api/rooms/${roomId}`, {
      method: "DELETE", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    if (res.ok) router.push("/lobby");
  }

  function sendSidebarMessage(content: string) {
    if (!sidebarChannelRef.current) return;
    const tempId = `temp-${Date.now()}`;
    const optimistic: ChatMessage = {
      id: tempId, content, type: "human", senderType: "HUMAN",
      createdAt: new Date().toISOString(), roomId, userId,
      channelId: sidebarChannelRef.current.id,
      user: { username },
    } as any;
    setSidebarMessages(prev => [...prev, optimistic]);
    getSocket().emit("sendMessage", {
      roomId, userId, username, content,
      channelId: sidebarChannelRef.current!.id,
    });
  }

  function sendSpectatorMessage(content: string) {
    if (!spectatorChatChannelRef.current) return;
    const tempId = `temp-${Date.now()}`;
    const optimistic: ChatMessage = {
      id: tempId, content, type: "human", senderType: "HUMAN",
      createdAt: new Date().toISOString(), roomId, userId,
      channelId: spectatorChatChannelRef.current,
      user: { username },
    } as any;
    setSpectatorChatMessages(prev => [...prev, optimistic]);
    getSocket().emit("sendMessage", {
      roomId, userId, username, content,
      channelId: spectatorChatChannelRef.current,
    });
  }

  async function createSidebarForChannel(channelId: string) {
    try {
      const res = await api(`${SERVER}/api/rooms/${roomId}/channels/${channelId}/sidebar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      if (res.ok) {
        const ch = await res.json();
        const sidebar = { id: ch.id, name: ch.name };
        setSidebarChannel(sidebar);
        sidebarChannelRef.current = sidebar;
        getSocket().emit("joinSidebar", { channelId: ch.id });
        api(`${SERVER}/api/channels/${ch.id}/messages`)
          .then(r => r.json())
          .then((msgs: ChatMessage[]) => setSidebarMessages(msgs))
          .catch(() => {});
        setSidebarOpen(true);
        setChannelRefresh(v => v + 1);
      }
    } catch { /* ignore */ }
  }

  async function createSubDebate(proposition: string) {
    if (!subDebateModal) return;
    setSubDebateCreating(true);
    try {
      const res = await api(`${SERVER}/api/rooms/${roomId}/sub-debates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId,
          proposition,
          messageId: subDebateModal.messageId,
          messagePreview: subDebateModal.content.slice(0, 120),
        }),
      });
      if (res.ok) {
        const channel = await res.json();
        setSubDebateModal(null);
        selectChannel(channel);
        setChannelRefresh(v => v + 1);
      }
    } finally {
      setSubDebateCreating(false);
    }
  }

  useEffect(() => {
    if (!inviteQuery.trim()) { setInviteResults([]); return; }
    const t = setTimeout(() => {
      api(`${SERVER}/api/users/search?q=${encodeURIComponent(inviteQuery)}&excludeId=${userId}`)
        .then(r => r.json()).then(setInviteResults).catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [inviteQuery, userId]);

  // Auto-dismiss transient toasts (socket errors, invite failures).
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  // Tick the composer countdown while a slow-mode cooldown OR a timed mute is
  // running, so both auto-clear without a reload. A mute expiry of 0 = indefinite
  // (no timer needed); null = not muted.
  const muteTickTarget = (typeof myMuteUntil === "number" && myMuteUntil > 0) ? myMuteUntil : 0;
  const tickTarget = Math.max(cooldownUntil, muteTickTarget);
  useEffect(() => {
    if (tickTarget <= Date.now()) return;
    setNowTs(Date.now());
    const iv = setInterval(() => {
      const t = Date.now();
      setNowTs(t);
      if (t >= tickTarget) clearInterval(iv);
    }, 500);
    return () => clearInterval(iv);
  }, [tickTarget]);

  function sendInvite(targetUsername: string) {
    if (roomId.startsWith("dm-")) return;
    setInviteStatus(p => ({ ...p, [targetUsername]: "sending" }));
    getSocket().emit("sendInvite", { targetUsername, roomName: roomId });
    // The ack is handled by a persistent inviteSent/inviteError listener matched on
    // targetUsername, so overlapping invites don't cross-resolve or leak handlers.
  }

  function sendMessage(content: string) {
    // Optimistic: show message immediately with a temp id
    const tempId = `temp-${Date.now()}`;
    const optimistic: ChatMessage = {
      id: tempId,
      content,
      type: content.startsWith('{"type":"image"') ? "image" : "human",
      senderType: "HUMAN",
      createdAt: new Date().toISOString(),
      roomId,
      userId,
      user: { username },
    } as any;
    setMessages((prev) => [...prev, optimistic]);

    const s = getSocket();
    s.emit("sendMessage", { roomId, userId, username, content, channelId: activeChannel?.id });

    // Start the local slow-mode countdown so the composer locks immediately. Only
    // when slow mode is on and I'm not exempt; the server is still the authority.
    const slow = (roomMeta as any)?.slowModeSeconds ?? 0;
    if (slow > 0 && !canModerate) { setCooldownUntil(Date.now() + slow * 1000); setNowTs(Date.now()); }
  }

  function handleReact(messageId: string, emoji: string) {
    getSocket().emit("addReaction", {
      messageId, emoji, roomName: roomId, channelId: activeChannel?.id ?? null,
    });
  }

  function handleEditMessage(messageId: string, content: string) {
    getSocket().emit("editMessage", {
      messageId, content, roomName: roomId, channelId: activeChannel?.id ?? null,
    });
  }

  function handleDeleteMessage(messageId: string) {
    getSocket().emit("deleteMessage", {
      messageId, roomName: roomId, channelId: activeChannel?.id ?? null,
    });
  }

  function summarize(since: Date | null) {
    if (summarizing) return;
    setSummarizeModalOpen(false);
    setSummarizing(true);
    const s = getSocket();
    s.emit("summarize", { roomId, since: since?.toISOString() ?? null, channelId: activeChannel?.id ?? null });
    s.once("summarizeDone", () => setSummarizing(false));
  }

  const activePositions = activeChannel?.isSubDebate
    ? (channelPositions[activeChannel.id] ?? {})
    : positions;
  const activeMyPosition = activeChannel?.isSubDebate
    ? channelPositions[activeChannel.id]?.[userId]?.position ?? null
    : myPosition;
  const activeStances = activeChannel?.isSubDebate ? ["FOR", "AGAINST"] : (stances.length > 0 ? stances : ["FOR", "AGAINST"]);
  const isOpinionated = !!(activeChannel?.isOpinionated || (roomMeta as any)?.isOpinionated);

  if (status === "loading") {
    return (
      <div className="flex h-full items-center justify-center bg-gray-50 dark:bg-gray-950">
        <div className="flex items-center gap-2.5 text-sm font-medium text-gray-500 dark:text-gray-400">
          <svg className="h-4 w-4 animate-spin text-brand-green-ink dark:text-brand-green" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 0 1 8-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <span className="motion-safe:animate-pulse">Loading…</span>
        </div>
      </div>
    );
  }

  if (roomFullMsg) {
    return (
      <div className="flex h-full items-center justify-center bg-gray-50 p-6 dark:bg-gray-950">
        <div role="alert" className="w-full max-w-sm rounded-2xl border border-gray-200 bg-white p-6 text-center shadow-elevated dark:border-gray-800 dark:bg-gray-900">
          <h2 className="font-display text-lg font-bold text-gray-900 dark:text-white">{roomFullMsg}</h2>
          <p className="mt-1.5 text-sm text-gray-600 dark:text-gray-400">
            It has reached its member limit. You can join once someone leaves, or if the owner raises the limit.
          </p>
          <button onClick={() => router.push("/lobby")}
            className="mt-5 w-full rounded-xl bg-orange-700 py-2.5 text-sm font-semibold text-white shadow-glow transition-colors hover:bg-orange-600">
            Back to Common Grounds
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full overflow-hidden">
      {/* A Rapid round is a focused duel with its own way out (the header's
          Leave / Rapid button — Leave asks, since leaving a live round forfeits).
          The group-room sidebar ("Common Grounds") doesn't belong around it,
          for players or spectators, live or finished. */}
      {isRapidMatch ? null : roomId.startsWith("arena-")
        ? <ArenaSidebar mobileOpen={mobileSidebarOpen} onMobileClose={() => setMobileSidebarOpen(false)} />
        : <Sidebar activeRoomName={roomId} mobileOpen={mobileSidebarOpen} onMobileClose={() => setMobileSidebarOpen(false)} />
      }

      {/* Channel list — only for non-DM, non-arena rooms */}
      {!roomId.startsWith("dm-") && !isBotRoom && !isCompetitiveRoom && (
        <div className={`
          border-r border-gray-200 dark:border-gray-800 flex flex-col bg-white dark:bg-gray-900
          ${mobileView === "channels" ? "flex" : "hidden"}
          w-full md:w-44 md:flex md:shrink-0
        `}>
          <div className="flex min-h-14 items-center border-b border-gray-200 dark:border-gray-800 px-3 gap-2 pt-safe">
            {/* Mobile: hamburger to open sidebar */}
            <button className="md:hidden shrink-0 rounded p-1 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-800 dark:hover:text-gray-200"
              onClick={() => setMobileSidebarOpen(true)}>
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
                <path fillRule="evenodd" d="M2 4.75A.75.75 0 0 1 2.75 4h14.5a.75.75 0 0 1 0 1.5H2.75A.75.75 0 0 1 2 4.75Zm0 10.5a.75.75 0 0 1 .75-.75h14.5a.75.75 0 0 1 0 1.5H2.75a.75.75 0 0 1-.75-.75ZM2 10a.75.75 0 0 1 .75-.75h7.5a.75.75 0 0 1 0 1.5h-7.5A.75.75 0 0 1 2 10Z" clipRule="evenodd" />
              </svg>
            </button>
            <span className="text-xs font-semibold text-gray-700 dark:text-gray-300 truncate">
              {isBotRoom
                ? `vs ${getBotById((roomMeta as any)?.botId)?.name ?? (roomMeta as any)?.botName ?? "Bot"}`
                : roomTitle(roomId, { proposition: (roomMeta as any)?.proposition })}
            </span>
          </div>
          <div className="flex-1 overflow-hidden">
            <ChannelList
              roomName={roomId}
              activeChannelId={activeChannel?.id ?? null}
              canEdit={isOwner || isAdmin}
              userId={userId}
              onSelectChannel={(ch) => { selectChannel(ch); setMobileView("chat"); }}
              refreshTrigger={channelRefresh}
            />
          </div>
        </div>
      )}

      <div className={`
        flex-col min-w-0
        ${mobileView === "chat" || roomId.startsWith("dm-") ? "flex" : "hidden"}
        flex-1 md:flex
      `}>
      <header className="flex items-center gap-2 border-b border-gray-200 dark:border-gray-800 px-3 md:px-6 pb-2.5 pt-safe">
        {/* Back to Debate Board — always visible for non-DM rooms */}
        {!roomId.startsWith("dm-") && (
          <button
            onClick={leaveRoom}
            className="shrink-0 flex items-center gap-1 rounded-lg px-1.5 py-1 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-800 dark:hover:text-gray-200 transition-colors"
            title={inLiveRapid ? "Leave the round (forfeits)" : isRapidMatch ? "Back to Rapid Fire" : tournamentHref ? "Back to the bracket" : "Back to Common Grounds"}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4 shrink-0">
              <path fillRule="evenodd" d="M11.78 5.22a.75.75 0 0 1 0 1.06L8.06 10l3.72 3.72a.75.75 0 1 1-1.06 1.06l-4.25-4.25a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 0Z" clipRule="evenodd" />
            </svg>
            <span className="hidden md:inline text-xs font-medium">{inLiveRapid ? "Leave" : isRapidMatch ? "Rapid" : "Board"}</span>
          </button>
        )}
        {/* Mobile-only: back to channel list for multi-channel rooms */}
        {!roomId.startsWith("dm-") && !isBotRoom && !isCompetitiveRoom && (
          <button className="md:hidden shrink-0 rounded p-1 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-300"
            onClick={() => setMobileView("channels")} title="Channels">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
              <path fillRule="evenodd" d="M2 4.75A.75.75 0 0 1 2.75 4h14.5a.75.75 0 0 1 0 1.5H2.75A.75.75 0 0 1 2 4.75Zm0 10.5a.75.75 0 0 1 .75-.75h14.5a.75.75 0 0 1 0 1.5H2.75a.75.75 0 0 1-.75-.75ZM2 10a.75.75 0 0 1 .75-.75h7.5a.75.75 0 0 1 0 1.5h-7.5A.75.75 0 0 1 2 10Z" clipRule="evenodd" />
            </svg>
          </button>
        )}
        <span className="text-base md:text-lg font-semibold truncate">
          {dmPartner
            ? `@ ${dmPartner}`
            : isBotRoom
            ? `vs ${getBotById((roomMeta as any)?.botId)?.name ?? (roomMeta as any)?.botName ?? "Bot"}`
            : isRapidMatch
            ? "Rapid Fire"
            // Which kind of match — "Competitive Match" covered three.
            : isCompetitiveRoom
            ? roomTitle(roomId)
            : activeChannel
            ? `#${activeChannel.name}`
            : roomTitle(roomId, { proposition: (roomMeta as any)?.proposition })}
        </span>
        {/* Fishbowl seat counter */}
        {(roomMeta as any)?.isFishbowl && (roomMeta as any)?.fishbowlSeats && (
          <span className="hidden sm:flex shrink-0 items-center gap-1 rounded-full bg-gray-100 dark:bg-gray-800 px-2.5 py-0.5 text-[11px] font-semibold text-gray-600 dark:text-gray-300">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-3 w-3">
              <path d="M8 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM5 9.5a3 3 0 0 0-3 3 .5.5 0 0 0 .5.5h11a.5.5 0 0 0 .5-.5 3 3 0 0 0-3-3H5Z" />
            </svg>
            {onlineMembers.filter(m => m.role !== "SPECTATOR").length}/{(roomMeta as any).fishbowlSeats} seats
          </span>
        )}
        {/* Spectator chat toggle — fishbowl rooms only, visible to everyone */}
        {!roomId.startsWith("dm-") && spectatorChatChannelId && (
          <button
            onClick={() => { setSpectatorChatOpen(v => !v); if (sidebarOpen) setSidebarOpen(false); }}
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-all ${
              spectatorChatOpen
                ? "border-brand-green bg-brand-green/10 text-brand-green-ink dark:text-brand-green"
                : "border-gray-300 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-400 dark:hover:border-gray-600 hover:text-gray-700 dark:hover:text-gray-300"
            }`}
            title={spectatorChatOpen ? "Hide spectator chat" : "Show spectator chat"}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-3 w-3">
              <path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z" />
              <path fillRule="evenodd" d="M1.38 8.28a.87.87 0 0 1 0-.566 7.003 7.003 0 0 1 13.239.006.87.87 0 0 1 0 .565A7.003 7.003 0 0 1 1.379 8.28ZM11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" clipRule="evenodd" />
            </svg>
            <span className="hidden sm:inline">Spectator chat</span>
          </button>
        )}
        {/* Side chat toggle — participants only in fishbowl rooms; all in regular rooms */}
        {!roomId.startsWith("dm-") && activeChannel && !activeChannel.isSidebar && myFishbowlRole !== "SPECTATOR" && (
          <button
            onClick={() => {
              if (sidebarChannel) {
                setSidebarOpen(v => !v);
              } else {
                createSidebarForChannel(activeChannel.id);
              }
              if (spectatorChatOpen) setSpectatorChatOpen(false);
            }}
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-all ${
              sidebarOpen && sidebarChannel
                ? "border-gray-300 dark:border-gray-500 bg-gray-200/60 dark:bg-gray-700/60 text-gray-700 dark:text-gray-300"
                : "border-gray-300 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-400 dark:hover:border-gray-600 hover:text-gray-700 dark:hover:text-gray-300"
            }`}
            title={sidebarChannel ? (sidebarOpen ? "Hide side chat" : "Show side chat") : "Add side chat"}
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{sidebarChannel ? "Side chat" : "Add side chat"}</span>
          </button>
        )}
        {/* Per-channel structure toggle — moderators, on a real (non-sidebar, non-sub-debate) channel */}
        {canModerate && !roomId.startsWith("dm-") && !!activeChannel && !activeChannel.isSidebar && !activeChannel.isSubDebate && (
          <button
            onClick={() => setDebateMode(debateTurn?.mode === "structured" ? "open" : "structured")}
            className={`ml-auto flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-all ${
              debateTurn?.mode === "structured"
                ? "border-brand-green bg-brand-green/10 text-brand-green-ink dark:text-brand-green"
                : "border-gray-300 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-400 dark:hover:border-gray-600 hover:text-gray-700 dark:hover:text-gray-300"
            }`}
            title={debateTurn?.mode === "structured" ? "Make this channel free chat" : "Make this channel structured (turn-based)"}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-3 w-3">
              <path fillRule="evenodd" d="M8 1.75a.75.75 0 0 1 .692.462l1.41 3.393 3.664.293a.75.75 0 0 1 .428 1.317l-2.791 2.39.853 3.575a.75.75 0 0 1-1.12.814L8 11.232l-3.136 2.762a.75.75 0 0 1-1.12-.814l.853-3.576-2.79-2.39a.75.75 0 0 1 .427-1.316l3.663-.293 1.41-3.393A.75.75 0 0 1 8 1.75Z" clipRule="evenodd" />
            </svg>
            <span className="hidden sm:inline">{debateTurn?.mode === "structured" ? "Structured on" : "Structure"}</span>
          </button>
        )}
        {/* Invite button — group rooms only. A match is between the people
            already in it; an invitee could only watch. */}
        {!roomId.startsWith("dm-") && !isCompetitiveRoom && (
          <button
            onClick={() => { setInviteOpen(v => !v); setInviteQuery(""); setInviteResults([]); setInviteStatus({}); }}
            className={`${(isOwner || isAdmin) ? "" : "ml-auto"} relative rounded-lg p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-300 transition-colors`}
            title="Invite user"
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
              <path d="M11 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM2.046 15.253c-.18.736.411 1.497 1.163 1.497H12.79c.752 0 1.343-.761 1.163-1.497C13.357 12.585 11.205 11 8 11s-5.357 1.585-5.954 3.253ZM15.5 7a.75.75 0 0 1 .75.75v1.5h1.5a.75.75 0 0 1 0 1.5h-1.5v1.5a.75.75 0 0 1-1.5 0v-1.5h-1.5a.75.75 0 0 1 0-1.5h1.5v-1.5A.75.75 0 0 1 15.5 7Z" />
            </svg>
          </button>
        )}

        {/* Single panel button — opens unified Room/Settings/AI panel. A Rapid
            round has two people and nothing to configure. */}
        {!isRapidMatch && <button
          onClick={() => { setPanelOpen(v => !v); }}
          className={`${(isOwner || isAdmin) && !roomId.startsWith("dm-") && !isCompetitiveRoom ? "ml-2" : (roomId.startsWith("dm-") || isCompetitiveRoom ? "ml-auto" : "")} relative rounded-lg p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-700 dark:hover:text-gray-300 transition-colors`}
          title="Room panel">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
            <path d="M10 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM1.49 15.326a.78.78 0 0 1-.358-.442 3 3 0 0 1 4.308-3.516 6.484 6.484 0 0 0-1.905 3.959c-.023.222-.014.442.025.654a4.97 4.97 0 0 1-2.07-.655ZM16.44 15.98a4.97 4.97 0 0 0 2.07-.654.78.78 0 0 0 .357-.442 3 3 0 0 0-4.308-3.517 6.484 6.484 0 0 1 1.907 3.96 2.32 2.32 0 0 1-.026.654ZM18 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM5.304 16.19a.844.844 0 0 1-.277-.71 5 5 0 0 1 9.947 0 .843.843 0 0 1-.277.71A6.975 6.975 0 0 1 10 18a6.974 6.974 0 0 1-4.696-1.81Z" />
          </svg>
          {onlineMembers.length > 0 && (
            <span className="absolute -right-0.5 -top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-brand-green-ink text-[9px] font-bold text-white">
              {onlineMembers.length}
            </span>
          )}
        </button>}
      </header>

      {/* Invite modal */}
      {inviteOpen && !roomId.startsWith("dm-") && (
        <div className="border-b border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                type="text"
                value={inviteQuery}
                onChange={e => setInviteQuery(e.target.value)}
                placeholder="Search by username…"
                autoFocus
                className="w-full rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green"
              />
              {inviteResults.length > 0 && (
                <div className="absolute left-0 right-0 top-full z-40 mt-1 overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-elevated">
                  {inviteResults.map(u => {
                    const st = inviteStatus[u.username];
                    return (
                      <div key={u.id} className="flex items-center gap-2.5 px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors">
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gray-200 dark:bg-gray-700 text-xs font-bold text-gray-700 dark:text-gray-300">
                          {u.username[0].toUpperCase()}
                        </span>
                        <span className="flex-1 text-sm text-gray-800 dark:text-gray-200">{u.username}</span>
                        <button
                          onClick={() => sendInvite(u.username)}
                          disabled={!!st}
                          className={`rounded-full px-3 py-0.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed ${
                            st === "sent" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300" :
                            st === "error" ? "bg-red-600/20 text-red-600 dark:text-red-400" :
                            "bg-orange-700 text-white hover:bg-orange-600"
                          }`}
                        >
                          {st === "sent" ? "Sent!" : st === "error" ? "Error" : st === "sending" ? "…" : "Invite"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <button
              onClick={() => setInviteOpen(false)}
              className="rounded-lg p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-600 dark:hover:text-gray-400 transition-colors"
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4">
                <path d="M5.28 4.22a.75.75 0 0 0-1.06 1.06L6.94 8l-2.72 2.72a.75.75 0 1 0 1.06 1.06L8 9.06l2.72 2.72a.75.75 0 1 0 1.06-1.06L9.06 8l2.72-2.72a.75.75 0 0 0-1.06-1.06L8 6.94 5.28 4.22Z" />
              </svg>
            </button>
          </div>
        </div>
      )}

      {/* Debate proposition + position picker */}
      {!roomId.startsWith("dm-") && (activeChannel?.isSubDebate || ((roomMeta as any)?.proposition)) && (
        <DebateHeader
          proposition={
            activeChannel?.isSubDebate
              ? ((activeChannel as any).proposition ?? "Sub-debate")
              : (roomMeta as any).proposition
          }
          stances={activeStances}
          positions={activePositions}
          myPosition={activeMyPosition}
          credibilityScores={credibilityScores}
          debateTurn={debateTurn}
          isOwner={isOwner}
          isAdmin={isAdmin}
          isOpinionated={isOpinionated}
          stanceCooldown={(roomMeta as any)?.stanceCooldown ?? 0}
          myLastSwitchedAt={myLastSwitchedAt}
          onSetPosition={setDebatePosition}
          onDetailsClick={() => setScorePanelOpen(true)}
          readOnly={fishbowlSpectator}
        />
      )}

      {/* Opinionated badge when there's no proposition/DebateHeader */}
      {!roomId.startsWith("dm-") && isOpinionated && !activeChannel?.isSubDebate && !(roomMeta as any)?.proposition && (
        <div className="shrink-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-1.5">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500">
            <path fillRule="evenodd" d="M1 8.74c0 .983.713 1.825 1.69 1.943L3 10.698V13.5a.5.5 0 0 0 .724.447L8 11.82l4.276 2.127A.5.5 0 0 0 13 13.5v-2.802l.31-.016A2 2 0 0 0 15 8.74V5a3 3 0 0 0-3-3H4a3 3 0 0 0-3 3v3.74Z" clipRule="evenodd" />
          </svg>
          <span className="text-[11px] font-bold uppercase tracking-widest text-gray-600 dark:text-gray-400">Opinionated chat</span>
          <span className="text-[11px] text-gray-500 dark:text-gray-400">· messages don&apos;t affect your Grounds Score</span>
        </div>
      )}

      {/* Fishbowl spectator banner */}
      {(roomMeta as any)?.isFishbowl && myFishbowlRole === "SPECTATOR" && (
        <div className="shrink-0 flex items-center gap-3 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4 shrink-0 text-gray-400 dark:text-gray-500">
            <path d="M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
            <path fillRule="evenodd" d="M.664 10.59a1.651 1.651 0 0 1 0-1.186A10.004 10.004 0 0 1 10 3c4.257 0 7.893 2.66 9.336 6.41.147.381.146.804 0 1.186A10.004 10.004 0 0 1 10 17c-4.257 0-7.893-2.66-9.336-6.41ZM14 10a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z" clipRule="evenodd" />
          </svg>
          <div className="flex-1 min-w-0">
            <span className="text-[11px] font-bold uppercase tracking-widest text-gray-600 dark:text-gray-400">Spectating</span>
            <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">You can watch but not send messages</span>
          </div>
          <button
            onClick={requestSeat}
            className="shrink-0 rounded-full bg-orange-700 px-3 py-1 text-xs font-semibold text-white shadow-glow hover:bg-orange-600 transition-colors"
          >
            Request a seat
          </button>
        </div>
      )}

      {/* Seat request notifications (owner only) */}
      {isOwner && seatRequests.length > 0 && (
        <div className="shrink-0 space-y-1.5 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2">
          {seatRequests.map(req => (
            <div key={req.userId} className="flex items-center gap-3">
              <span className="flex-1 text-xs text-gray-600 dark:text-gray-300">
                <span className="font-semibold text-gray-800 dark:text-gray-100">{req.username}</span> is requesting a debate seat
              </span>
              <button onClick={() => grantSeat(req.userId)} className="rounded-full bg-orange-700 px-3 py-0.5 text-xs font-semibold text-white shadow-glow hover:bg-orange-600 transition-colors">Grant</button>
              <button onClick={() => setSeatRequests(prev => prev.filter(r => r.userId !== req.userId))} className="text-xs font-medium text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors">Dismiss</button>
            </div>
          ))}
        </div>
      )}

      {/* Rapid Fire round discarded — no winner, no rating change */}
      {voidedReason && (
        // Capped and scrollable: with the aftermath and coach panels inside, the
        // banner grew past a phone's height and pushed the thread off screen.
        <div className="shrink-0 max-h-[60vh] overflow-y-auto border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="text-[11px] font-bold uppercase tracking-widest text-gray-600 dark:text-gray-400">Round voided</span>
            <span className="text-xs text-gray-600 dark:text-gray-300">{voidedReason}</span>
            <button onClick={() => router.push(isRapidMatch ? "/rapid" : tournamentHref ?? "/compete")}
              className="ml-auto shrink-0 rounded-full bg-orange-700 px-3 py-1 text-[11px] font-semibold text-white shadow-glow transition-colors hover:bg-orange-600">
              {isRapidMatch ? "Find another →" : tournamentHref ? "Back to the bracket →" : "Back to Battle Grounds →"}
            </button>
          </div>
          {/* A voided round was still a debate — it can still have moved someone. */}
          {!isSpectator && (
            <div className="mx-auto max-w-xl space-y-4">
              <RapidAftermath roomName={roomId} />
              <MatchCoach roomName={roomId} />
            </div>
          )}
        </div>
      )}

      {/* Competitive proposition bar — the decisive element, so it reads as one */}
      {isCompetitiveRoom && matchState === "active" && propLabels && (() => {
        // A debater reads the bar as "me vs them", on the left in green — not as
        // whichever slot the pairing happened to deal them, which put one of the
        // two players on the right, in red, in every round. Spectators get it as
        // dealt.
        const mySide: "A" | "B" | null = isSpectator ? null
          : isTeamMatch ? myTeamSide
          : parsedMatchConfig?.challengerId === userId ? "A"
          : parsedMatchConfig?.challengedId === userId ? "B" : null;
        const leftPrice = mySide === "B" ? 1 - propPriceA : propPriceA;
        const leftLabel = mySide ? "You" : propLabels.a;
        const rightLabel = mySide === "B" ? propLabels.a : propLabels.b;
        // Rapid's floor: under it, each side, the round is void whatever the bar
        // says — which players only found out when it voided.
        const countOf = (id?: string) => (id ? messages.filter((m) => (m as any).userId === id).length : 0);
        const opponentId = parsedMatchConfig?.challengerId === userId ? parsedMatchConfig?.challengedId : parsedMatchConfig?.challengerId;
        const mine = countOf(userId), theirs = countOf(opponentId);
        const belowFloor = isRapidMatch && !!mySide && (mine < RAPID_FLOOR || theirs < RAPID_FLOOR);
        return (
        <div className="shrink-0 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2.5">
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[11px] font-bold uppercase tracking-wider text-gray-600 dark:text-gray-400">Proposition</span>
            <button onClick={() => setBarExplainerOpen(v => !v)} aria-expanded={barExplainerOpen}
              className="text-[11px] font-semibold text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200">
              how it moves
            </button>
            {isRapidMatch && (
              <button onClick={() => { const on = !sfxOn; setSfxOn(on); setSfxMuted(!on); }}
                aria-pressed={sfxOn} title={sfxOn ? "Mute round sounds" : "Turn round sounds on"}
                className="rounded p-0.5 text-gray-500 transition-colors hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200">
                <span className="sr-only">{sfxOn ? "Mute round sounds" : "Turn round sounds on"}</span>
                {sfxOn ? (
                  <svg viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5" aria-hidden><path d="M10 3.75a.75.75 0 0 0-1.264-.546L4.703 7H3.167a.75.75 0 0 0-.7.48A6.985 6.985 0 0 0 2 10c0 .887.165 1.737.468 2.52.111.29.39.48.7.48h1.535l4.033 3.796A.75.75 0 0 0 10 16.25V3.75ZM15.95 5.05a.75.75 0 0 0-1.06 1.061 5.5 5.5 0 0 1 0 7.778.75.75 0 0 0 1.06 1.06 7 7 0 0 0 0-9.899Z" /><path d="M13.829 7.172a.75.75 0 0 0-1.061 1.06 2.5 2.5 0 0 1 0 3.536.75.75 0 0 0 1.06 1.06 4 4 0 0 0 0-5.656Z" /></svg>
                ) : (
                  <svg viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5" aria-hidden><path d="M10.047 3.062a.75.75 0 0 1 .453.688v12.5a.75.75 0 0 1-1.264.546L5.203 13H2.667a.75.75 0 0 1-.7-.48A6.985 6.985 0 0 1 1.5 10c0-.887.165-1.737.468-2.52a.75.75 0 0 1 .7-.48h2.535l4.033-3.796a.75.75 0 0 1 .811-.142ZM13.78 7.22a.75.75 0 1 0-1.06 1.06L14.44 10l-1.72 1.72a.75.75 0 0 0 1.06 1.06l1.72-1.72 1.72 1.72a.75.75 0 1 0 1.06-1.06L16.56 10l1.72-1.72a.75.75 0 0 0-1.06-1.06L15.5 8.94l-1.72-1.72Z" /></svg>
                )}
              </button>
            )}
            {winCondition.type === "proposition" && (
              <span className="text-[11px] text-gray-500 dark:text-gray-400">· win at {(winCondition as { type: "proposition"; threshold: number }).threshold}%</span>
            )}
            {belowFloor ? (
              <span className="text-[11px] text-gray-500 dark:text-gray-400">
                · counts after {RAPID_FLOOR} each — you {Math.min(mine, RAPID_FLOOR)}/{RAPID_FLOOR}, them {Math.min(theirs, RAPID_FLOOR)}/{RAPID_FLOOR}
              </span>
            ) : isRapidMatch && (
              <span className="hidden text-[11px] text-gray-500 dark:text-gray-400 sm:inline">· leader wins when you both move on</span>
            )}
            {/* Forfeit lives here only for proposition rooms; exchanges/time rooms carry it in their own banners */}
            {winCondition.type === "proposition" && !isSpectator && (
              <button onClick={() => triggerJudge(true)} className="ml-auto shrink-0 rounded-full border border-red-800/50 px-2.5 py-0.5 text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/20 transition-colors">Forfeit</button>
            )}
            {isRapidMatch && !isSpectator && (
              <div className="ml-auto flex items-center gap-2">
                {/* Two-party handshake — makes it obvious why one press alone doesn't end it. */}
                <span className="hidden items-center gap-1 sm:flex" title="Both players must agree to move on before the round ends">
                  <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide transition-colors ${moveOnMine ? "border-emerald-500 bg-emerald-50 text-brand-green-ink dark:bg-emerald-950/40 dark:text-brand-green" : "border-gray-300 text-gray-400 dark:border-gray-700 dark:text-gray-500"}`}>You</span>
                  <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide transition-colors ${moveOnTheirs ? "border-emerald-500 bg-emerald-50 text-brand-green-ink dark:bg-emerald-950/40 dark:text-brand-green" : "border-gray-300 text-gray-400 dark:border-gray-700 dark:text-gray-500"}`}>Them</span>
                </span>
                <button onClick={moveOn}
                  title={moveOnMine ? "Waiting for them to agree. Click to stay in." : "Ends the round on the bar — only if they agree too."}
                  className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                    moveOnTheirs && !moveOnMine
                      ? "bg-orange-700 text-white shadow-glow hover:bg-orange-600 motion-safe:animate-pulse"
                      : moveOnMine
                        ? "border border-gray-400 text-gray-600 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-400 dark:hover:bg-gray-800"
                        : "border border-orange-700/50 text-orange-700 hover:bg-orange-50 dark:text-orange-400 dark:hover:bg-orange-900/20"
                  }`}>
                  {moveOnMine ? "Waiting for them…" : moveOnTheirs ? "Agree to move on →" : "Move on →"}
                </button>
                {/* Ending it alone, when they won't agree. Limited — see
                    rapidForceEndCheck on the server. */}
                {showForceEnd && (
                  <button onClick={() => setForceConfirmOpen(true)} disabled={forceEndSpent}
                    title={forceEndSpent
                      ? `You've used today's ${forceEnds?.limit ?? 3} early endings`
                      : rapidQuiet
                        ? "They've stopped replying — end the round on the bar"
                        : `They won't agree? End it on the bar. ${forceEnds?.remaining ?? "?"} of ${forceEnds?.limit ?? 3} left today.`}
                    className="shrink-0 rounded-full border border-gray-300 px-2.5 py-1 text-[11px] font-semibold text-gray-600 transition-colors hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">
                    {rapidQuiet ? "They've gone quiet · End now" : `End now · ${forceEnds?.remaining ?? "–"} left`}
                  </button>
                )}
              </div>
            )}
          </div>
          {(() => {
            // A swing, as the viewer sees the bar: which way it went, and by how much.
            if (!swing || !isRapidMatch) return null;
            const leftGain = mySide === "B" ? -swing.deltaA : swing.deltaA;
            const pts = Math.round(Math.abs(leftGain) * 100);
            return (
              <div className="relative h-0">
                <span key={swing.key} aria-live="polite"
                  // Centred on the bar itself (not above it, where it covered the
                  // Move on / End now buttons), on the side that gained.
                  className={`pointer-events-none absolute top-[-5px] z-10 rounded-full px-2.5 py-0.5 text-sm font-black tabular-nums text-white shadow-lg ring-2 ring-white dark:ring-gray-950 motion-safe:animate-swingFloat ${leftGain >= 0 ? "left-[18%] bg-emerald-500" : "right-[18%] bg-rose-500"}`}>
                  {leftGain >= 0 ? "◀ +" : "+"}{pts}{leftGain >= 0 ? "" : " ▶"}
                </span>
              </div>
            );
          })()}
          <div className="relative">
          {/* A big swing flares the bar. Its own element, so the bar itself
              never remounts and keeps sliding to the new split. */}
          {swing && isRapidMatch && Math.abs(swing.deltaA) >= SWING_BIG && (
            <span key={`flare-${swing.key}`} aria-hidden className="pointer-events-none absolute inset-0 rounded-full motion-safe:animate-swingFlare" />
          )}
          <div className="relative flex h-3.5 overflow-hidden rounded-full bg-gray-100 shadow-inner dark:bg-gray-800">
            <div className="bg-emerald-500 transition-all duration-700" style={{ width: `${Math.round(leftPrice * 100)}%` }} />
            <div className="bg-rose-500 transition-all duration-700" style={{ width: `${Math.round((1 - leftPrice) * 100)}%` }} />
            {/* 50% reference line */}
            <div className="pointer-events-none absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-white/70 dark:bg-gray-950/60" />
            {/* Pulse acknowledging each shift; the segments keep their own 700ms tween. */}
            <div key={Math.round(propPriceA * 100)} className="pointer-events-none absolute inset-0 bg-white opacity-0 motion-safe:animate-barFlash" />
          </div>
          </div>
          <div className="mt-1.5 flex items-start justify-between gap-3 text-[11px]">
            <span className={`font-semibold ${leftPrice >= 0.5 ? "text-emerald-700 dark:text-emerald-300" : "text-emerald-700/60 dark:text-emerald-300/50"}`}>
              <span className="tabular-nums text-sm font-bold">{Math.round(leftPrice * 100)}%</span> {leftLabel}
            </span>
            <span className={`text-right font-semibold ${leftPrice < 0.5 ? "text-rose-700 dark:text-rose-300" : "text-rose-700/60 dark:text-rose-300/50"}`}>
              {rightLabel} <span className="tabular-nums text-sm font-bold">{Math.round((1 - leftPrice) * 100)}%</span>
            </span>
          </div>
          {barExplainerOpen && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-gray-600 dark:text-gray-400">
              Every message is judged on accuracy, relevance to the claim, evidence and logic. The bar
              compares the average quality of each side&rsquo;s arguments, so saying more only helps if
              it&rsquo;s good — one strong point beats four weak ones.
            </p>
          )}
        </div>
        );
      })()}

      {/* Match progress banner */}
      {(isBotRoom || isCompetitiveRoom) && matchState === "active" && winCondition.type === "exchanges" && (
        <div className="shrink-0 flex items-center gap-3 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2">
          <svg viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500">
            <path d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.751.751 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z" />
          </svg>
          <div className="flex flex-1 items-center gap-2 min-w-0 flex-wrap">
            <span className="text-[11px] font-bold uppercase tracking-widest text-gray-600 dark:text-gray-400">{isBotRoom ? "Training Grounds Match" : roomId.startsWith("trn-") ? "Tournament Match" : "Battle Grounds Match"}</span>
            <span className="text-[11px] text-gray-500 dark:text-gray-400">·</span>
            <span className="text-[11px] font-medium tabular-nums text-gray-500 dark:text-gray-400">{myTurnCount} / {winCondition.limit} exchanges</span>
            <div className="flex gap-0.5 ml-1">
              {Array.from({ length: winCondition.limit }).map((_, i) => (
                <span key={i} className={`h-1.5 w-1.5 rounded-full transition-colors ${i < myTurnCount ? "bg-brand-green" : "bg-gray-200 dark:bg-gray-700"}`} />
              ))}
            </div>
          </div>
          {/* A spectator has no scores of their own and nothing to forfeit (the
              server refuses it); these buttons only showed them errors. */}
          {!isSpectator && <>
          <button onClick={() => setScorePanelOpen(true)}
            className="shrink-0 rounded-full border border-gray-300 px-2.5 py-0.5 text-[11px] font-semibold text-gray-600 transition-colors hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">Scores</button>
          <button onClick={() => triggerJudge(true)} className="shrink-0 rounded-full border border-red-800/50 px-2.5 py-0.5 text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/20 transition-colors">Forfeit</button>
          </>}
        </div>
      )}
      {(isBotRoom || isCompetitiveRoom) && matchState === "active" && winCondition.type === "time" && (
        <div className="shrink-0 flex items-center gap-3 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2">
          <svg viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500">
            <path fillRule="evenodd" d="M1 8a7 7 0 1 1 14 0A7 7 0 0 1 1 8Zm7.75-4.25a.75.75 0 0 0-1.5 0V8c0 .414.336.75.75.75h3.25a.75.75 0 0 0 0-1.5h-2.5v-3.5Z" clipRule="evenodd" />
          </svg>
          <div className="flex flex-1 items-center gap-2 min-w-0">
            <span className="text-[11px] font-bold uppercase tracking-widest text-gray-600 dark:text-gray-400">{isBotRoom ? "Training Grounds Match" : roomId.startsWith("trn-") ? "Tournament Match" : "Battle Grounds Match"}</span>
            <span className="text-[11px] text-gray-500 dark:text-gray-400">·</span>
            {timeLeft !== null && (
              <span className={`text-[11px] font-mono font-bold tabular-nums ${timeLeft <= 30 ? "text-red-600 dark:text-red-400" : "text-gray-700 dark:text-gray-200"}`}>
                {String(Math.floor(timeLeft / 60)).padStart(2, "0")}:{String(timeLeft % 60).padStart(2, "0")}
              </span>
            )}
            <div className="flex-1 h-1.5 rounded-full bg-gray-200 dark:bg-gray-800 overflow-hidden mx-1">
              {timeLeft !== null && (
                <div
                  className={`h-full transition-all duration-1000 ${timeLeft <= 30 ? "bg-red-500" : "bg-brand-green"}`}
                  style={{ width: `${(timeLeft / (winCondition.minutes * 60)) * 100}%` }}
                />
              )}
            </div>
          </div>
          {/* A spectator has no scores of their own and nothing to forfeit (the
              server refuses it); these buttons only showed them errors. */}
          {!isSpectator && <>
          <button onClick={() => setScorePanelOpen(true)}
            className="shrink-0 rounded-full border border-gray-300 px-2.5 py-0.5 text-[11px] font-semibold text-gray-600 transition-colors hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">Scores</button>
          <button onClick={() => triggerJudge(true)} className="shrink-0 rounded-full border border-red-800/50 px-2.5 py-0.5 text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/20 transition-colors">Forfeit</button>
          </>}
        </div>
      )}
      {isBotRoom && matchState === "active" && winCondition.type === "proposition" && (
        <div className="shrink-0 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2.5 space-y-1.5">
          <div className="flex items-center gap-2">
            <svg viewBox="0 0 16 16" fill="currentColor" className="h-3 w-3 shrink-0 text-gray-400 dark:text-gray-500">
              <path d="M7.457 3.843A1.5 1.5 0 0 1 8.5 3.002L13 3a1 1 0 0 1 1 1v1a1 1 0 0 1-1 1l-4.5-.002a1.5 1.5 0 0 1-1.043-.841L6.9 3.75l.557.093zM3 8.998l4.5.002a1.5 1.5 0 0 1 1.043.841L9.1 11.25l-.557-.093A1.5 1.5 0 0 1 7.5 11.998L3 12a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1z"/>
            </svg>
            <span className="text-[11px] font-bold uppercase tracking-widest text-gray-600 dark:text-gray-400">Proposition Bar</span>
            <span className="text-[11px] text-gray-500 dark:text-gray-400">·</span>
            <span className="text-[11px] text-gray-500 dark:text-gray-400">win at {winCondition.threshold}%</span>
            {!isSpectator && <button onClick={() => triggerJudge(true)} className="ml-auto shrink-0 rounded-full border border-red-800/50 px-2.5 py-0.5 text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/20 transition-colors">Forfeit</button>}
          </div>
          {/* Sliding proposition bar */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold text-rose-700 dark:text-rose-300 shrink-0 w-8 text-right">Bot</span>
            <div className="relative flex-1 h-3 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden shadow-inner">
              {/* Bot zone (left) */}
              <div className="absolute inset-y-0 left-0 bg-rose-500 rounded-full transition-all duration-700" style={{ width: `${100 - propositionScore}%` }} />
              {/* Human zone (right) */}
              <div className="absolute inset-y-0 right-0 bg-emerald-500 rounded-full transition-all duration-700" style={{ width: `${propositionScore}%` }} />
              {/* Center needle */}
              <div className="absolute inset-y-0 w-0.5 bg-white/80 dark:bg-gray-950/70 transition-all duration-700" style={{ left: `${propositionScore}%`, transform: "translateX(-50%)" }} />
            </div>
            <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300 shrink-0 w-8">You</span>
          </div>
        </div>
      )}
      {(isBotRoom || (isCompetitiveRoom && !isRapidMatch)) && !isSpectator && judgeError && matchState === "active" && (
        <div role="alert" className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-amber-200 dark:border-amber-900/40 bg-amber-50 dark:bg-amber-950/20 px-4 py-2">
          <span className="text-xs text-amber-800 dark:text-amber-200">{judgeError} Nothing was recorded.</span>
          <button onClick={() => { setJudgeError(null); triggerJudge(false); }}
            className="ml-auto shrink-0 rounded-full bg-orange-700 px-3 py-1 text-[11px] font-semibold text-white shadow-glow transition-colors hover:bg-orange-600">
            Judge it again
          </button>
        </div>
      )}
      {isSpectator && (
        <div className="shrink-0 flex items-center justify-center gap-2 border-b border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/20 px-4 py-2">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full motion-safe:animate-ping rounded-full bg-red-500 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
          </span>
          <span className="text-[11px] font-bold uppercase tracking-widest text-red-600 dark:text-red-400">Spectating — you&apos;re watching this match live</span>
        </div>
      )}
      {(isBotRoom || isCompetitiveRoom) && matchState === "judging" && (
        <div className="shrink-0 flex items-center justify-center gap-2.5 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-3">
          <svg className="h-4 w-4 animate-spin text-brand-green-ink dark:text-brand-green" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 0 1 8-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <span className="text-xs font-semibold text-gray-600 dark:text-gray-300">
            {rapidScoring ? "You both moved on — scoring the last arguments…" : "Judging the debate…"}
          </span>
        </div>
      )}
      {(isBotRoom || isCompetitiveRoom) && matchState === "ended" && matchResult && resultDismissed && (
        <div className="shrink-0 flex items-center justify-center gap-2 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-1.5">
          <span className="text-[11px] font-medium text-gray-500 dark:text-gray-400">This match has ended.</span>
          <button onClick={() => setResultDismissed(false)} className="rounded-full bg-orange-700 px-2.5 py-0.5 text-[11px] font-semibold text-white shadow-glow hover:bg-orange-600 transition-colors">View result</button>
        </div>
      )}

      {(() => {
        const anyPanelOpen = (sidebarOpen && !!sidebarChannel) || (spectatorChatOpen && !!spectatorChatChannelId);
        return (
      <div className={`flex flex-1 overflow-hidden min-h-0 ${anyPanelOpen ? "flex-row" : "flex-col"}`}>
        {/* Main chat column — hidden on mobile when sidebar is open (sidebar takes full screen instead) */}
        <div className={`relative flex-col flex-1 overflow-hidden min-w-0 ${anyPanelOpen ? "hidden md:flex" : "flex"}`}>
          {/* Match result overlay — dismissible so the transcript stays viewable after the match ends */}
          {(isBotRoom || isCompetitiveRoom) && matchState === "ended" && matchResult && !resultDismissed && (() => {
            // Spectators get a neutral result (no "you won/lost", no personal ELO)
            if (isSpectator) {
              const heading = matchResult.isTeam
                ? `Team ${matchResult.winningSide} Wins`
                : `${onlineMembers.find(m => m.userId === matchResult.winnerId)?.username
                    // The bar's labels name both sides even after they've left the room.
                    ?? (matchResult.winnerId === matchResult.challengerId ? propLabels?.a : propLabels?.b)
                    ?? (matchResult.winnerId === matchResult.challengerId ? "Challenger" : "Opponent")} Wins`;
              return (
                <div className="absolute inset-0 z-20 flex overflow-y-auto p-4 bg-gray-50/85 dark:bg-gray-950/85 backdrop-blur-sm">
                  <button onClick={() => setResultDismissed(true)} aria-label="Close result and view transcript" className="absolute right-3 top-3 z-10 rounded-full bg-gray-100/80 dark:bg-gray-800/80 p-2 text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 hover:text-gray-800 dark:hover:text-gray-200 transition-colors">
                    <svg viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4"><path fillRule="evenodd" d="M5.47 5.47a.75.75 0 0 1 1.06 0L8 6.94l1.47-1.47a.75.75 0 1 1 1.06 1.06L9.06 8l1.47 1.47a.75.75 0 1 1-1.06 1.06L8 9.06 6.53 10.53a.75.75 0 0 1-1.06-1.06L6.94 8 5.47 6.53a.75.75 0 0 1 0-1.06Z" clipRule="evenodd"/></svg>
                  </button>
                  <div className="m-auto w-full max-w-sm rounded-2xl border border-gray-200 bg-white shadow-hero dark:border-gray-800 dark:bg-gray-900 p-6 text-center space-y-4 motion-safe:animate-popIn">
                    <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-amber-100 dark:bg-amber-950 ring-2 ring-amber-700">
                      <svg viewBox="0 0 24 24" fill="currentColor" className="h-8 w-8 text-amber-600 dark:text-amber-400">
                        <path d="M5 16L3 5l5.5 5L12 4l3.5 6L21 5l-2 11H5zm14 3c0 .6-.4 1-1 1H6c-.6 0-1-.4-1-1v-1h14v1z" />
                      </svg>
                    </div>
                    <div>
                      <h2 className="font-display text-2xl font-bold tracking-tight text-gray-900 dark:text-white">{heading}</h2>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{matchResult.isTeam ? "Team match" : isRapidMatch ? "Rapid Fire round" : "1v1 match"} · you spectated</p>
                    </div>
                    <MatchMoments moments={matchResult.moments} />
                    <p className="text-xs leading-relaxed text-gray-600 dark:text-gray-300 italic">"{matchResult.verdict}"</p>
                    <button onClick={() => router.push(isRapidMatch ? "/rapid" : "/compete")} className="w-full rounded-xl bg-orange-700 py-2.5 text-sm font-semibold text-white shadow-glow hover:bg-orange-600 transition-colors active:scale-[0.98] motion-reduce:active:scale-100">
                      {isRapidMatch ? "Back to Rapid Fire" : "Back to Battle Grounds"}
                    </button>
                  </div>
                </div>
              );
            }
            if (matchResult.isTeam) {
              const won = myTeamSide != null && myTeamSide === matchResult.winningSide;
              const myEloAfter = (matchResult.eloAfter ?? {})[userId] ?? 0;
              const myEloBefore = (matchResult.eloBefore ?? {})[userId] ?? myEloAfter;
              const myEloChange = myEloAfter - myEloBefore;
              return (
                <div className="absolute inset-0 z-20 flex overflow-y-auto p-4 bg-gray-50/85 dark:bg-gray-950/85 backdrop-blur-sm">
                  <button onClick={() => setResultDismissed(true)} aria-label="Close result and view transcript" className="absolute right-3 top-3 z-10 rounded-full bg-gray-100/80 dark:bg-gray-800/80 p-2 text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 hover:text-gray-800 dark:hover:text-gray-200 transition-colors">
                    <svg viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4"><path fillRule="evenodd" d="M5.47 5.47a.75.75 0 0 1 1.06 0L8 6.94l1.47-1.47a.75.75 0 1 1 1.06 1.06L9.06 8l1.47 1.47a.75.75 0 1 1-1.06 1.06L8 9.06 6.53 10.53a.75.75 0 0 1-1.06-1.06L6.94 8 5.47 6.53a.75.75 0 0 1 0-1.06Z" clipRule="evenodd"/></svg>
                  </button>
                  <div className="m-auto w-full max-w-sm rounded-2xl border border-gray-200 bg-white shadow-hero dark:border-gray-800 dark:bg-gray-900 p-6 text-center space-y-4 motion-safe:animate-popIn">
                    <div className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full ${won ? "bg-emerald-100 dark:bg-emerald-950 ring-2 ring-emerald-700" : "bg-red-100 dark:bg-red-950 ring-2 ring-red-800"}`}>
                      {won ? (
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-8 w-8 text-emerald-600 dark:text-emerald-400">
                          <circle cx="12" cy="12" r="10"/><polyline points="9 12 11 14 15 10"/>
                        </svg>
                      ) : (
                        <svg viewBox="0 0 24 24" fill="currentColor" className="h-8 w-8 text-red-600 dark:text-red-400">
                          <path fillRule="evenodd" d="M5.47 5.47a.75.75 0 0 1 1.06 0L12 10.94l5.47-5.47a.75.75 0 1 1 1.06 1.06L13.06 12l5.47 5.47a.75.75 0 1 1-1.06 1.06L12 13.06l-5.47 5.47a.75.75 0 0 1-1.06-1.06L10.94 12 5.47 6.53a.75.75 0 0 1 0-1.06Z" clipRule="evenodd"/>
                        </svg>
                      )}
                    </div>
                    <div>
                      <h2 className={`font-display text-2xl font-bold tracking-tight ${won ? "text-emerald-700 dark:text-emerald-300" : "text-red-600 dark:text-red-400"}`}>
                        {won ? "Your Team Won!" : "Your Team Lost"}
                      </h2>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Team {matchResult.winningSide} takes it</p>
                    </div>
                    <p className="text-xs leading-relaxed text-gray-600 dark:text-gray-300 italic">"{matchResult.verdict}"</p>
                    <div className={`rounded-xl px-4 py-2.5 ring-1 ${won ? "bg-emerald-100 dark:bg-emerald-950/40 ring-emerald-900/40" : "bg-red-100 dark:bg-red-950/30 ring-red-900/30"}`}>
                      {/* Team play has its own ladder; this isn't the 1v1 rating. */}
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Team rating</p>
                      <p className={`text-xl font-bold tabular-nums mt-0.5 ${myEloChange >= 0 ? "text-emerald-700 dark:text-emerald-300" : "text-red-600 dark:text-red-400"}`}>
                        {myEloChange >= 0 ? "+" : ""}{myEloChange} → {myEloAfter}
                      </p>
                    </div>
                    <button onClick={() => router.push("/compete")} className="w-full rounded-xl bg-orange-700 py-2.5 text-sm font-semibold text-white shadow-glow hover:bg-orange-600 transition-colors active:scale-[0.98] motion-reduce:active:scale-100">
                      Return to Battle Grounds
                    </button>
                  </div>
                </div>
              );
            }
            if (isCompetitiveRoom) {
              const won = matchResult.winnerId === userId;
              const myEloChange = (matchResult.challengerId === userId
                ? matchResult.challengerEloChange
                : matchResult.challengedEloChange) ?? 0;
              const myEloAfter = (matchResult.challengerId === userId
                ? matchResult.challengerEloAfter
                : matchResult.challengedEloAfter) ?? 0;
              return (
                <div className="absolute inset-0 z-20 flex overflow-y-auto p-4 bg-gray-50/85 dark:bg-gray-950/85 backdrop-blur-sm">
                  <button onClick={() => setResultDismissed(true)} aria-label="Close result and view transcript" className="absolute right-3 top-3 z-10 rounded-full bg-gray-100/80 dark:bg-gray-800/80 p-2 text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 hover:text-gray-800 dark:hover:text-gray-200 transition-colors">
                    <svg viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4"><path fillRule="evenodd" d="M5.47 5.47a.75.75 0 0 1 1.06 0L8 6.94l1.47-1.47a.75.75 0 1 1 1.06 1.06L9.06 8l1.47 1.47a.75.75 0 1 1-1.06 1.06L8 9.06 6.53 10.53a.75.75 0 0 1-1.06-1.06L6.94 8 5.47 6.53a.75.75 0 0 1 0-1.06Z" clipRule="evenodd"/></svg>
                  </button>
                  <div className="m-auto w-full max-w-sm rounded-2xl border border-gray-200 bg-white shadow-hero dark:border-gray-800 dark:bg-gray-900 p-6 text-center space-y-4 motion-safe:animate-popIn">
                    <div className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full ${won ? "bg-emerald-100 dark:bg-emerald-950 ring-2 ring-emerald-700" : "bg-red-100 dark:bg-red-950 ring-2 ring-red-800"}`}>
                      {won ? (
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-8 w-8 text-emerald-600 dark:text-emerald-400">
                          <circle cx="12" cy="12" r="10"/><polyline points="9 12 11 14 15 10"/>
                        </svg>
                      ) : (
                        <svg viewBox="0 0 24 24" fill="currentColor" className="h-8 w-8 text-red-600 dark:text-red-400">
                          <path fillRule="evenodd" d="M5.47 5.47a.75.75 0 0 1 1.06 0L12 10.94l5.47-5.47a.75.75 0 1 1 1.06 1.06L13.06 12l5.47 5.47a.75.75 0 1 1-1.06 1.06L12 13.06l-5.47 5.47a.75.75 0 0 1-1.06-1.06L10.94 12 5.47 6.53a.75.75 0 0 1 0-1.06Z" clipRule="evenodd"/>
                        </svg>
                      )}
                    </div>
                    <div>
                      <h2 className={`font-display text-2xl font-bold tracking-tight ${won ? "text-emerald-700 dark:text-emerald-300" : "text-red-600 dark:text-red-400"}`}>
                        {won ? "You Won!" : "You Lost"}
                      </h2>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{isRapidMatch ? "Rapid Fire" : tournamentHref ? "Tournament match" : "Competitive Match"}</p>
                    </div>
                    <MatchMoments moments={matchResult.moments} />
                    <p className="text-xs leading-relaxed text-gray-600 dark:text-gray-300 italic">"{matchResult.verdict}"</p>
                    {/* Bracket matches are unranked: no rating moves, so no
                        "+0 → 0" box. The bracket is what advances. */}
                    {tournamentHref ? (
                      <p className="text-xs text-gray-600 dark:text-gray-300">{won ? "You advance in the bracket." : "You're out of this bracket."} Tournament matches are unranked.</p>
                    ) : <div className={`rounded-xl px-4 py-2.5 ring-1 ${won ? "bg-emerald-100 dark:bg-emerald-950/40 ring-emerald-900/40" : "bg-red-100 dark:bg-red-950/30 ring-red-900/30"}`}>
                      {/* Rapid settles on its own ladder, so it isn't the Battle
                          Grounds "ELO" this label used to imply. */}
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">{isRapidMatch ? "Rapid rating" : "ELO Change"}</p>
                      <p className={`text-xl font-bold tabular-nums mt-0.5 ${myEloChange >= 0 ? "text-emerald-700 dark:text-emerald-300" : "text-red-600 dark:text-red-400"}`}>
                        {myEloChange >= 0 ? "+" : ""}{myEloChange} → {myEloAfter}
                      </p>
                    </div>}
                    {/* Closes the loop: whichever way the match went, ask if it moved them. */}
                    {/* Asked after every match fought over a curated claim, not
                        just Rapid ones. The component no-ops when the round has
                        no proposition to record a belief against, so free-text
                        challenges simply never see it. */}
                    {!isSpectator && <RapidAftermath roomName={roomId} />}
                    {!isSpectator && <MatchCoach roomName={roomId} />}
                    <div className="flex gap-2">
                      {/* The tape is the artifact the match leaves behind — where
                          the bar moved, which claims scored, where it turned. */}
                      <button onClick={() => router.push(`/match/${encodeURIComponent(roomId)}/review`)}
                        className="min-h-11 flex-1 rounded-xl border border-gray-300 py-2.5 text-sm font-semibold text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">
                        Review the tape
                      </button>
                      <button onClick={() => router.push(isRapidMatch ? "/rapid" : tournamentHref ?? "/compete")} className="min-h-11 flex-1 rounded-xl bg-orange-700 py-2.5 text-sm font-semibold text-white shadow-glow transition-colors hover:bg-orange-600 active:scale-[0.98] motion-reduce:active:scale-100">
                        {isRapidMatch ? "Find another →" : tournamentHref ? "Back to the bracket" : "Back to Battle Grounds"}
                      </button>
                    </div>
                  </div>
                </div>
              );
            }
            const bot = getBotById(matchResult.botId);
            const won = matchResult.winner === "human";
            return (
              <div className="absolute inset-0 z-20 flex overflow-y-auto p-4 bg-gray-50/85 dark:bg-gray-950/85 backdrop-blur-sm">
                  <button onClick={() => setResultDismissed(true)} aria-label="Close result and view transcript" className="absolute right-3 top-3 z-10 rounded-full bg-gray-100/80 dark:bg-gray-800/80 p-2 text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 hover:text-gray-800 dark:hover:text-gray-200 transition-colors">
                    <svg viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4"><path fillRule="evenodd" d="M5.47 5.47a.75.75 0 0 1 1.06 0L8 6.94l1.47-1.47a.75.75 0 1 1 1.06 1.06L9.06 8l1.47 1.47a.75.75 0 1 1-1.06 1.06L8 9.06 6.53 10.53a.75.75 0 0 1-1.06-1.06L6.94 8 5.47 6.53a.75.75 0 0 1 0-1.06Z" clipRule="evenodd"/></svg>
                  </button>
                <div className="m-auto w-full max-w-sm rounded-2xl border border-gray-200 bg-white shadow-hero dark:border-gray-800 dark:bg-gray-900 p-6 text-center space-y-4 motion-safe:animate-popIn">
                  <div className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full ${won ? "bg-emerald-100 dark:bg-emerald-950 ring-2 ring-emerald-700" : "bg-red-100 dark:bg-red-950 ring-2 ring-red-800"}`}>
                    {won ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-8 w-8 text-emerald-600 dark:text-emerald-400">
                        <circle cx="12" cy="12" r="10" />
                        <polyline points="9 12 11 14 15 10" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="currentColor" className="h-8 w-8 text-red-600 dark:text-red-400">
                        <path fillRule="evenodd" d="M5.47 5.47a.75.75 0 0 1 1.06 0L12 10.94l5.47-5.47a.75.75 0 1 1 1.06 1.06L13.06 12l5.47 5.47a.75.75 0 1 1-1.06 1.06L12 13.06l-5.47 5.47a.75.75 0 0 1-1.06-1.06L10.94 12 5.47 6.53a.75.75 0 0 1 0-1.06Z" clipRule="evenodd" />
                      </svg>
                    )}
                  </div>
                  <div>
                    <h2 className={`font-display text-2xl font-bold tracking-tight ${won ? "text-emerald-700 dark:text-emerald-300" : "text-red-600 dark:text-red-400"}`}>
                      {won ? "You Won!" : "You Lost"}
                    </h2>
                    {bot
                      ? <p className="mt-0.5 text-sm text-gray-500 dark:text-gray-400">vs. {bot.name} — {bot.title}</p>
                      : matchResult.botName
                        ? <p className="mt-0.5 text-sm text-gray-500 dark:text-gray-400">vs. {matchResult.botName} — custom opponent</p>
                        : null}
                  </div>
                  <p className="text-xs leading-relaxed text-gray-600 dark:text-gray-300 italic">"{matchResult.verdict}"</p>
                  {/* Only ranked matches feed the Grounds Score; a practice
                      match used to show a "+2.0" that never applied. */}
                  {(matchResult as any).ranked === false ? (
                    <p className="rounded-xl bg-gray-100 px-4 py-2.5 text-xs text-gray-600 ring-1 ring-gray-200 dark:bg-gray-800/60 dark:text-gray-300 dark:ring-gray-700">
                      Practice match — it doesn&apos;t change your Grounds Score or rating.
                    </p>
                  ) : (
                  <div className={`rounded-xl px-4 py-2.5 ring-1 ${won ? "bg-emerald-100 dark:bg-emerald-950/40 ring-emerald-900/40" : "bg-red-100 dark:bg-red-950/30 ring-red-900/30"}`}>
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Grounds Score Impact</p>
                    <p className={`text-xl font-bold tabular-nums mt-0.5 ${won ? "text-emerald-700 dark:text-emerald-300" : "text-red-600 dark:text-red-400"}`}>
                      {matchResult.scoreImpact > 0 ? "+" : ""}{matchResult.scoreImpact.toFixed(1)}
                    </p>
                  </div>
                  )}
                  {/* Coaching is most useful on practice matches, and Arena was the
                      one result screen missing it. Note the transcript this reads is
                      pruned once the user is 5 matches past this one (arena-judge),
                      so an old match can 422 — MatchCoach renders nothing in that case. */}
                  {!isSpectator && <MatchCoach roomName={roomId} />}
                  <div className="flex gap-2">
                    <button
                      onClick={() => router.push("/arena")}
                      className="flex-1 rounded-xl bg-orange-700 py-2.5 text-sm font-semibold text-white shadow-glow hover:bg-orange-600 transition-colors active:scale-[0.98] motion-reduce:active:scale-100"
                    >
                      Return to Training Grounds
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}

          {!roomId.startsWith("dm-") && !isBotRoom && !isCompetitiveRoom && !activeChannel ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gray-100 dark:bg-gray-800">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-6 w-6 text-gray-400 dark:text-gray-500">
                  <path fillRule="evenodd" d="M10 2c-4.418 0-8 3.134-8 7 0 1.76.743 3.37 1.97 4.6a.75.75 0 0 1 .214.583l-.153 1.98a.5.5 0 0 0 .72.49l2.34-1.17a.75.75 0 0 1 .52-.062A9.36 9.36 0 0 0 10 16c4.418 0 8-3.134 8-7s-3.582-7-8-7Z" clipRule="evenodd" />
                </svg>
              </div>
              <p className="font-display text-base font-semibold text-gray-700 dark:text-gray-200">Select a channel to start chatting</p>
            </div>
          ) : (
            <>
              {/* Competitive: topic + stances banner (Rapid carries the claim
                  in the post at the top of its thread instead) */}
              {isCompetitiveRoom && !isRapidMatch && parsedMatchConfig?.topic && (
                <div className="shrink-0 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2.5 flex items-center gap-2.5">
                  <svg viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
                  </svg>
                  <span className="flex-1 text-xs text-gray-700 dark:text-gray-300 leading-snug">{parsedMatchConfig.topic}</span>
                  {myStanceInMatch && (
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${myStanceInMatch === "affirmative" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300" : "bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300"}`}>
                      You: {myStanceInMatch === "affirmative" ? "FOR" : "AGAINST"}
                    </span>
                  )}
                </div>
              )}

              {/* Arena: topic banner */}
              {isBotRoom && matchTopic && (
                <div className="shrink-0 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2.5 flex items-center gap-2.5">
                  <svg viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500">
                    <path fillRule="evenodd" d="M8 1.75a.75.75 0 0 1 .692.462l1.41 3.393 3.664.293a.75.75 0 0 1 .428 1.317l-2.791 2.39.853 3.575a.75.75 0 0 1-1.12.814L8 11.979l-3.136 1.015a.75.75 0 0 1-1.12-.814l.853-3.574-2.79-2.39a.75.75 0 0 1 .427-1.318l3.663-.293 1.41-3.393A.75.75 0 0 1 8 1.75Z" clipRule="evenodd" />
                  </svg>
                  <span className="flex-1 text-xs text-gray-700 dark:text-gray-300 leading-snug">{matchTopic}</span>
                  {matchStance && (
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      matchStance === "affirmative"
                        ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                        : "bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300"
                    }`}>
                      {matchStance === "affirmative" ? "FOR" : "AGAINST"}
                    </span>
                  )}
                </div>
              )}
              {activeChannel?.isSubDebate && activeChannel.proposition && (
                <div className="shrink-0 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/60 px-4 py-2 flex items-start gap-2">
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500">
                    <path fillRule="evenodd" d="M4.22 4.22a.75.75 0 0 1 1.06 0L8 6.94l2.72-2.72a.75.75 0 1 1 1.06 1.06L9.06 8l2.72 2.72a.75.75 0 0 1-1.06 1.06L8 9.06l-2.72 2.72a.75.75 0 0 1-1.06-1.06L6.94 8 4.22 5.28a.75.75 0 0 1 0-1.06Z" clipRule="evenodd" />
                    <path d="M3 1.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM11.5 1.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM3 11.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM11.5 11.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z" />
                  </svg>
                  <div>
                    <span className="text-[11px] font-bold uppercase tracking-widest text-gray-600 dark:text-gray-400">Sub-debate</span>
                    <p className="text-xs text-gray-700 dark:text-gray-300 leading-relaxed">{activeChannel.proposition}</p>
                    {activeChannel.parentMessagePreview && (
                      <p className="mt-0.5 text-[10px] italic text-gray-500 dark:text-gray-400 line-clamp-1">"{activeChannel.parentMessagePreview}"</p>
                    )}
                  </div>
                </div>
              )}
              {/* In a match every message is already staked, what was said
                  stands (the server refuses edits and self-deletes too), a
                  sub-debate would split a two-person round, and only the
                  debaters may challenge — a spectator's challenge would be a
                  vote on the outcome. Rapid also drops the lifetime credibility
                  chip, which read as a rival score to the bar. */}
              {isRapidMatch && parsedMatchConfig?.topic ? (
                // A Rapid round is a post and its replies, not a chat: the
                // claim on top, the two debaters taking turns beneath it.
                <RapidThread
                  topic={parsedMatchConfig.topic}
                  categoryLabel={categoryLabel}
                  startedAt={(roomMeta as any)?.createdAt ?? null}
                  sides={rapidSides}
                  messages={messages}
                  claims={claims}
                  currentUserId={userId}
                  onChallenge={inLiveRapid ? challengeClaim : undefined}
                  typingName={rapidSides.find((s) => s.id !== userId && typingUsers.has(s.id))?.name ?? null}
                  messageRefs={messageRefs}
                  endRef={bottomRef}
                  freshVerdicts={freshVerdicts}
                  swing={swing?.messageId && swing.authorIsA != null
                    ? { messageId: swing.messageId, points: Math.round((swing.authorIsA ? swing.deltaA : -swing.deltaA) * 100), key: swing.key }
                    : null}
                />
              ) : (
              <ChatWindow messages={messages} currentUsername={username} currentUserId={userId} isAdmin={isAdmin} messageRefs={messageRefs} streamingMsgs={streamingMsgs} claims={claims} credibilityScores={credibilityScores} positions={activePositions} stances={activeStances}
                onStakeClaim={isOpinionated || isCompetitiveRoom ? undefined : stakeClaim}
                onChallengeClaim={isOpinionated || fishbowlSpectator || (isCompetitiveRoom && (isSpectator || !myStanceInMatch || matchState !== "active")) ? undefined : challengeClaim}
                onUserClick={(uid, uname) => setProfileModal({ userId: uid, username: uname })}
                onSubDebate={isCompetitiveRoom || fishbowlSpectator ? undefined : (msgId, content) => setSubDebateModal({ messageId: msgId, content })}
                onReact={handleReact}
                onEdit={isCompetitiveRoom ? undefined : handleEditMessage}
                onDelete={isCompetitiveRoom && !isAdmin ? undefined : handleDeleteMessage} />
              )}
              {!isRapidMatch && <div ref={bottomRef} />}
            </>
          )}
        </div>
        {/* Sidebar chat panel (participants) */}
        {sidebarOpen && sidebarChannel && (
          <SidebarChat
            messages={sidebarMessages}
            currentUsername={username}
            onSend={sendSidebarMessage}
            onClose={() => setSidebarOpen(false)}
          />
        )}
        {/* Spectator chat panel (fishbowl rooms) */}
        {spectatorChatOpen && spectatorChatChannelId && (
          <SidebarChat
            messages={spectatorChatMessages}
            currentUsername={username}
            onSend={sendSpectatorMessage}
            onClose={() => setSpectatorChatOpen(false)}
            variant="spectator"
            readOnly={myFishbowlRole !== "SPECTATOR"}
          />
        )}
      </div>
        );
      })()}

      {/* Poll suggestion banner — group rooms only */}
      {pollSuggestion && !isCompetitiveRoom && !fishbowlSpectator && (
        <PollBanner
          suggestion={pollSuggestion}
          onDismiss={() => setPollSuggestion(null)}
          onConfirm={createPoll}
        />
      )}

      {/* Active polls */}
      {activePolls.length > 0 && !isCompetitiveRoom && (
        <div className="shrink-0 max-h-64 overflow-y-auto border-t border-gray-200/60 dark:border-gray-800/60">
          {activePolls.map(poll => (
            <PollCard
              key={poll.id}
              poll={poll}
              currentUserId={userId}
              canClose={isOwner || isAdmin || poll.createdBy === userId}
              onVote={votePoll}
              onClose={closePoll}
              readOnly={fishbowlSpectator}
            />
          ))}
        </div>
      )}

      {/* Rapid is a timed duel; an AI summary of it mid-round is an assistant
          by another name. */}
      {/* No AI summary in any match — it's an assistant for one side, and the
          server refuses it — so a match keeps only Share Link. The button used
          to sit there in Battle Grounds, team and bracket matches doing nothing. */}
      {!isRapidMatch && <FunctionsBar onSummarize={isCompetitiveRoom ? undefined : () => setSummarizeModalOpen(true)} summarizing={summarizing} />}

      {/* Typing indicator (Rapid shows it in the thread, as "is replying…") */}
      {typingUsers.size > 0 && !isRapidMatch && (() => {
        const names = Array.from(typingUsers.values());
        const label = names.length === 1
          ? `${names[0]} is typing`
          : names.length === 2
          ? `${names[0]} and ${names[1]} are typing`
          : `${names[0]} and ${names.length - 1} others are typing`;
        return (
          <div className="flex items-center gap-2 px-5 py-1.5 text-xs text-gray-600 dark:text-gray-400">
            <span className="flex gap-0.5">
              <span className="h-1.5 w-1.5 rounded-full bg-gray-300 dark:bg-gray-400 animate-bounce" style={{ animationDelay: "0ms" }} />
              <span className="h-1.5 w-1.5 rounded-full bg-gray-300 dark:bg-gray-400 animate-bounce" style={{ animationDelay: "150ms" }} />
              <span className="h-1.5 w-1.5 rounded-full bg-gray-300 dark:bg-gray-400 animate-bounce" style={{ animationDelay: "300ms" }} />
            </span>
            <span>{label}</span>
          </div>
        );
      })()}

      {/* Turn-based debate banner */}
      {debateTurn?.mode === "structured" && !roomId.startsWith("dm-") && (
        <TurnBanner
          turn={debateTurn}
          myPosition={fishbowlSpectator ? null : activeMyPosition}
          myUserId={userId}
          isOwner={isOwner}
          isAdmin={isAdmin}
          onClaimFloor={claimFloor}
          onPassTurn={passTurn}
          onEndStructured={() => setDebateMode("open")}
          stances={activeStances}
          passVote={passVote}
        />
      )}

      {(roomId.startsWith("dm-") || isBotRoom || isCompetitiveRoom || activeChannel) && (() => {
        const isSidebarChannel = activeChannel?.isSidebar === true;
        const isSpectating = (roomMeta as any)?.isFishbowl && myFishbowlRole === "SPECTATOR";
        const isStructured = debateTurn?.mode === "structured" && !roomId.startsWith("dm-") && !isSidebarChannel;
        const isMyTurn = debateTurn?.currentSpeakerId === userId;
        const floorClaimed = !!debateTurn?.currentSpeakerId;
        const isMySide = myPosition === debateTurn?.currentSide;
        const arenaLocked = (isBotRoom || isCompetitiveRoom) && matchState !== "active";
        // Moderation gates (mods are exempt from lock + slow mode; mute applies to all).
        // Driven by my own expiry so a timed mute auto-unlocks the composer when it lapses.
        const iAmMuted = myMuteUntil === 0 || (typeof myMuteUntil === "number" && myMuteUntil > 0 && myMuteUntil > nowTs);
        const roomLockedForMe = !!(roomMeta as any)?.isLocked && !canModerate;
        const slowSecs = (roomMeta as any)?.slowModeSeconds ?? 0;
        const cooldownLeft = (!canModerate && slowSecs > 0 && cooldownUntil > nowTs)
          ? Math.max(0, Math.ceil((cooldownUntil - nowTs) / 1000)) : 0;
        const locked = iAmMuted || roomLockedForMe || cooldownLeft > 0 || isSpectator || isSpectating || (isStructured && !isMyTurn) || arenaLocked;
        const reason = iAmMuted
          ? "You've been muted by a moderator"
          : roomLockedForMe
          ? "This room is locked — only moderators can post"
          : cooldownLeft > 0
          ? `Slow mode — wait ${cooldownLeft}s before sending again`
          : isSpectator
          ? "You're spectating this match — watching only"
          : arenaLocked
          ? matchState === "judging"
            ? "Judging in progress…"
            : "The match has ended"
          : isSpectating
          ? "You're spectating — request a seat above to participate"
          : isStructured
          ? !myPosition || myPosition === "NEUTRAL"
            ? "Set a FOR or AGAINST position to participate in structured debate"
            : !isMySide
            ? `Waiting for the ${debateTurn?.currentSide} side to speak…`
            : floorClaimed
            ? `${debateTurn?.currentSpeakerName} has the floor`
            : "Claim the floor above to speak"
          : undefined;
        if (isRapidMatch) {
          // Turn-based, text only, no @-mentions or @Claude. Off-turn you can
          // still draft; only sending waits.
          const opp = rapidOpponent?.name ?? "your opponent";
          const hold = !locked && rapidTurn && !myRapidTurn
            ? (rapidTurn.count(userId) + (rapidOpponent ? rapidTurn.count(rapidOpponent.id) : 0) === 0
                ? `${opp} opens`
                : `${opp}'s turn`)
            : undefined;
          const lastOpp = [...messages].reverse().find((m) => m.userId && m.userId === rapidOpponent?.id);
          return <MessageInput onSend={sendMessage} onTyping={emitTyping} onStopTyping={emitStopTyping}
            disabled={locked} disabledReason={reason} holdReason={hold}
            placeholder={lastOpp ? `Reply to ${opp}…` : "Make your opening point…"}
            allowImages={false} allowMentions={false} />;
        }
        // Matches are judged on text, so an image scores nothing and an
        // @-mention pinged people into someone else's round. Both are off in
        // every match (the server refuses them too), not only Rapid.
        if (isCompetitiveRoom) {
          return <MessageInput onSend={sendMessage} onTyping={emitTyping} onStopTyping={emitStopTyping}
            disabled={locked} disabledReason={reason} allowImages={false} allowMentions={false} />;
        }
        return <MessageInput onSend={sendMessage} onTyping={emitTyping} onStopTyping={emitStopTyping} disabled={locked} disabledReason={reason} members={onlineMembers.map(m => ({ id: m.userId, username: m.username }))} />;
      })()}

      {summarizeModalOpen && (
        <SummarizeModal onConfirm={summarize} onClose={() => setSummarizeModalOpen(false)} />
      )}

      {forceConfirmOpen && (() => {
        const mine = Math.round((parsedMatchConfig?.challengerId === userId ? propPriceA : 1 - propPriceA) * 100);
        const standing = Math.abs(mine - 50) < 2 ? "it's dead level, so it would be void" : mine > 50 ? `you lead at ${mine}%` : `you trail at ${mine}%`;
        return (
          <ConfirmModal
            title="End the round now?"
            message={`It settles on the bar as if you'd both moved on — right now ${standing}. ${rapidQuiet
              ? "They've stopped replying, so this doesn't count toward your daily limit."
              : `Uses 1 of your ${forceEnds?.limit ?? 3} early endings today.`}`}
            confirmLabel="End on the bar"
            danger={false}
            onConfirm={confirmForceEnd}
            onCancel={() => setForceConfirmOpen(false)}
          />
        );
      })()}

      {leaveConfirmOpen && (
        <ConfirmModal
          title="Leave this round?"
          message={`Leaving forfeits — your opponent takes the round. If either of you has fewer than ${RAPID_FLOOR} messages, it's void instead: no result, no rating change.`}
          confirmLabel="Leave and forfeit"
          onConfirm={confirmLeaveRapid}
          onCancel={() => setLeaveConfirmOpen(false)}
        />
      )}

      {profileModal && (
        <UserProfileModal userId={profileModal.userId} onClose={() => setProfileModal(null)} />
      )}

      {subDebateModal && (
        <SubDebateModal
          messageContent={subDebateModal.content}
          loading={subDebateCreating}
          onConfirm={createSubDebate}
          onClose={() => setSubDebateModal(null)}
        />
      )}

      <ScoreBreakdownPanel
        open={scorePanelOpen}
        onClose={() => setScorePanelOpen(false)}
        roomName={roomId}
        positions={activePositions}
        credibilityScores={credibilityScores}
        stances={activeStances}
      />

      <RoomPanel
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        tab={panelTab}
        roomId={roomId}
        meta={roomMeta}
        onlineMembers={onlineMembers}
        currentUserId={userId}
        isOwner={isOwner}
        isAdmin={isAdmin}
        onKick={kickUser}
        onGrantSeat={grantSeat}
        onRevokeSeat={revokeSeat}
        onMetaUpdate={(meta) => setRoomMeta(prev => ({ ...(prev ?? {}), ...meta } as any))}
        onDelete={(isOwner || isAdmin) ? deleteRoom : undefined}
        moderatorIds={moderatorIds}
        mutedUserIds={mutedUserIds}
        canModerate={canModerate}
        slowModeSeconds={(roomMeta as any)?.slowModeSeconds ?? 0}
        isLocked={!!(roomMeta as any)?.isLocked}
        onPromoteModerator={promoteModerator}
        onDemoteModerator={demoteModerator}
        onMute={muteUser}
        onUnmute={unmuteUser}
        onSetSlowMode={setSlowMode}
        onSetLock={setRoomLock}
        defaultDebateMode={defaultDebateMode}
        onSetDefaultMode={setRoomDefaultMode}
      />

      {toast && (
        <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[70] flex justify-center px-4">
          <div role="status" className="pointer-events-auto flex max-w-md items-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm text-gray-800 shadow-elevated animate-fadeInUp dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100">
            <span className="min-w-0 flex-1">{toast}</span>
            <button onClick={() => setToast(null)} aria-label="Dismiss" className="shrink-0 rounded p-0.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">
              <svg viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5"><path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L6.94 8 5.22 9.72a.75.75 0 1 0 1.06 1.06L8 9.06l1.72 1.72a.75.75 0 1 0 1.06-1.06L9.06 8l1.72-1.72a.75.75 0 0 0-1.06-1.06L8 6.94 6.28 5.22Z" /></svg>
            </button>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
