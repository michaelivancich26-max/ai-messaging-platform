"use client";

import ClaimBadge from "@/components/ClaimBadge";
import type { ChatMessage, ClaimInfo } from "@/lib/types";

export interface RapidSide { id: string; name: string; stance: "affirmative" | "negative" }

interface Props {
  topic: string;
  categoryLabel?: string | null;
  startedAt?: string | null;
  sides: RapidSide[];
  messages: ChatMessage[];
  claims: Record<string, ClaimInfo>;
  currentUserId: string;
  // Only a debater in a live round may challenge, and never their own point.
  onChallenge?: (claimId: string) => void;
  // The opponent is composing their reply.
  typingName?: string | null;
  messageRefs?: React.MutableRefObject<Record<string, HTMLDivElement | null>>;
  // Scrolled into view as replies arrive; lives inside this scroller.
  endRef?: React.Ref<HTMLDivElement>;
  // Verdicts that arrived live, by message id — each gets a stamp. The page
  // removes an entry once its stamp has played.
  freshVerdicts?: Record<string, { status: string; key: number }>;
  // The reply that just moved the bar a lot, and by how much (in points, from
  // its author's side: positive helped them).
  swing?: { messageId: string; points: number; key: number } | null;
}

const STAMP: Record<string, { label: string; cls: string }> = {
  SUPPORTED: { label: "Supported", cls: "border-emerald-600 text-emerald-600 dark:border-emerald-400 dark:text-emerald-400" },
  REFUTED:   { label: "Refuted",   cls: "border-rose-600 text-rose-600 dark:border-rose-400 dark:text-rose-400" },
  CONTESTED: { label: "Contested", cls: "border-amber-600 text-amber-600 dark:border-amber-400 dark:text-amber-400" },
};

// A verdict, landing: a rubber stamp over the reply it judged.
function VerdictStamp({ status }: { status: string }) {
  const s = STAMP[status];
  if (!s) return null;
  return (
    <span aria-hidden
      className={`pointer-events-none absolute left-1/2 top-1/2 z-10 select-none whitespace-nowrap rounded-md border-[3px] bg-white/85 px-3 py-0.5 font-display text-xl font-black uppercase tracking-[0.18em] shadow-sm dark:bg-gray-950/85 motion-safe:animate-stampIn motion-reduce:hidden ${s.cls}`}
      style={{ transform: "translate(-50%, -50%) rotate(-10deg)" }}>
      {s.label}
    </span>
  );
}

function ago(iso?: string | null): string {
  if (!iso) return "";
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}

function time(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function Avatar({ name, stance, size = "md" }: { name: string; stance?: RapidSide["stance"]; size?: "md" | "lg" }) {
  const ring = stance === "affirmative" ? "ring-emerald-500/60" : stance === "negative" ? "ring-rose-500/60" : "ring-gray-300 dark:ring-gray-700";
  const dim = size === "lg" ? "h-10 w-10 text-sm" : "h-8 w-8 text-xs";
  return (
    <span className={`flex ${dim} shrink-0 items-center justify-center rounded-full bg-gray-100 font-bold text-gray-700 ring-2 ${ring} dark:bg-gray-800 dark:text-gray-200`}>
      {name[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

function StanceChip({ stance }: { stance: RapidSide["stance"] }) {
  return stance === "affirmative"
    ? <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">For</span>
    : <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">Against</span>;
}

// A Rapid round, laid out as what it's modelled on: a post and the argument
// in its replies. The claim is the post; the two debaters take turns beneath
// it, each reply answering the one before. Replies chain down a thread line
// rather than indenting a level per turn, which would run off a phone screen
// within a few exchanges.
export default function RapidThread({ topic, categoryLabel, startedAt, sides, messages, claims, currentUserId, onChallenge, typingName, messageRefs, endRef, freshVerdicts, swing }: Props) {
  const sideOf = (id: string | null) => sides.find((s) => s.id === id);
  const nameOf = (id: string | null, fallback?: string) => (id === currentUserId ? "You" : sideOf(id)?.name ?? fallback ?? "Debater");
  const replies = messages.filter((m) => m.type !== "summary" && m.type !== "ai_interjection");
  const opener = sides.find((s) => s.stance === "affirmative") ?? sides[0];

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 py-5">
        {/* The post */}
        <article className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-800 dark:bg-gray-900">
          <header className="flex items-center gap-2.5">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-100 text-orange-700 dark:bg-orange-950/60 dark:text-orange-300" aria-hidden>
              <svg viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5"><path d="M11.983 1.907a.75.75 0 0 0-1.292-.657l-8.5 9.5A.75.75 0 0 0 2.75 12h6.572l-1.305 6.093a.75.75 0 0 0 1.292.657l8.5-9.5A.75.75 0 0 0 17.25 8h-6.572l1.305-6.093Z" /></svg>
            </span>
            <div className="min-w-0 leading-tight">
              <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">Rapid Fire</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {[categoryLabel, startedAt ? ago(startedAt) : null].filter(Boolean).join(" · ")}
              </p>
            </div>
          </header>
          <p className="mt-3 font-display text-lg font-semibold leading-snug text-gray-900 dark:text-gray-100 sm:text-xl">{topic}</p>
          <footer className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-gray-100 pt-3 text-xs text-gray-600 dark:border-gray-800 dark:text-gray-400">
            {sides.map((s) => (
              <span key={s.id} className="flex items-center gap-1.5">
                <Avatar name={s.name} stance={s.stance} />
                <span className="font-semibold text-gray-800 dark:text-gray-200">{s.id === currentUserId ? "You" : s.name}</span>
                <StanceChip stance={s.stance} />
              </span>
            ))}
            <span className="ml-auto tabular-nums">{replies.length} {replies.length === 1 ? "reply" : "replies"}</span>
          </footer>
        </article>

        {/* The replies */}
        <ol className="mt-4">
          {replies.length === 0 && opener && (
            <li className="px-1 py-6 text-center text-sm text-gray-500 dark:text-gray-400">
              {opener.id === currentUserId
                ? "You're arguing FOR, so you open. Make your case."
                : `${opener.name} argues FOR and opens the round.`}
            </li>
          )}
          {replies.map((m, i) => {
            const author = m.userId;
            const side = sideOf(author);
            const claim = claims[m.id];
            const prev = replies[i - 1];
            const isLast = i === replies.length - 1 && !typingName;
            const removed = m.type === "deleted" || !!m.deletedAt;
            const isImage = m.content.startsWith('{"type":"image"');
            const fresh = freshVerdicts?.[m.id];
            const swung = swing && swing.messageId === m.id ? swing : null;
            return (
              <li key={m.id} ref={(el) => { if (messageRefs) messageRefs.current[m.id] = el as unknown as HTMLDivElement; }}
                className="flex gap-3">
                {/* Avatar, with the thread line running down to the next reply */}
                <div className="flex flex-col items-center">
                  <Avatar name={side?.name ?? m.user?.username ?? "?"} stance={side?.stance} />
                  {!isLast && <span className="my-1 w-0.5 flex-1 rounded-full bg-gray-200 dark:bg-gray-800" aria-hidden />}
                </div>
                <div className={`min-w-0 flex-1 ${isLast ? "pb-2" : "pb-5"}`}>
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                    <span className="font-semibold text-gray-900 dark:text-gray-100">{nameOf(author, m.user?.username)}</span>
                    {side && <StanceChip stance={side.stance} />}
                    <span className="text-gray-500 dark:text-gray-400">· {time(m.createdAt)}</span>
                  </div>
                  {prev && (
                    <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">
                      Replying to <span className="font-medium text-gray-600 dark:text-gray-300">{prev.userId === currentUserId ? "you" : `@${sideOf(prev.userId)?.name ?? prev.user?.username ?? "them"}`}</span>
                    </p>
                  )}
                  {/* The reply, with whatever just happened to it on top. The stamp
                      is keyed on its verdict, so a second verdict (after a
                      challenge) plays again; the reply itself never remounts —
                      that replayed the swing chip when the stamp cleared. */}
                  <div className={`relative ${fresh?.status === "REFUTED" ? "motion-safe:animate-shake" : ""}`}>
                    <p className={`mt-1 whitespace-pre-wrap break-words text-[15px] leading-relaxed ${removed ? "italic text-gray-400 dark:text-gray-500" : "text-gray-800 dark:text-gray-200"} ${m.id.startsWith("temp-") ? "opacity-60" : ""}`}>
                      {removed ? "Removed by a moderator." : isImage ? "[image]" : m.content}
                    </p>
                    {fresh && !removed && <VerdictStamp key={fresh.key} status={fresh.status} />}
                    {swung && (
                      <span key={swung.key} aria-live="polite"
                        className={`pointer-events-none absolute -top-3 right-0 rounded-full px-2 py-0.5 text-sm font-black tabular-nums shadow-md motion-safe:animate-swingFloat ${swung.points >= 0 ? "bg-emerald-500 text-white" : "bg-rose-500 text-white"}`}>
                        {swung.points >= 0 ? "+" : "−"}{Math.abs(swung.points)} swing
                      </span>
                    )}
                  </div>
                  {claim && !removed && (
                    <ClaimBadge claim={claim}
                      canChallenge={!!onChallenge && claim.claimantId !== currentUserId && claim.status !== "PENDING"}
                      onChallenge={(id) => onChallenge?.(id)} />
                  )}
                </div>
              </li>
            );
          })}
          {typingName && (
            <li className="flex items-center gap-3 text-sm text-gray-500 dark:text-gray-400">
              <span className="flex h-8 w-8 items-center justify-center">
                <span className="flex gap-0.5">
                  <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-gray-400" style={{ animationDelay: "0ms" }} />
                  <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-gray-400" style={{ animationDelay: "150ms" }} />
                  <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-gray-400" style={{ animationDelay: "300ms" }} />
                </span>
              </span>
              {typingName} is replying…
            </li>
          )}
        </ol>
        <div ref={endRef} />
      </div>
    </div>
  );
}
