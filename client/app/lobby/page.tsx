"use client";

import { useState, useEffect, useCallback } from "react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import Sidebar from "@/components/Sidebar";
import { api } from "@/lib/api";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { roomLabel } from "@/lib/roomNames";

const SERVER = process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:3001";

// ─── Trending Strip ──────────────────────────────────────────────────────────
interface TrendingTopic { headline: string; proposition: string; source: string; roomName: string; sourceUrl?: string; }

const TRENDING_COLLAPSED_KEY = "cg:trending:collapsed";

function TrendingStrip({ onStartDebate }: { onStartDebate: (proposition: string) => void }) {
  const router = useRouter();
  const [topics, setTopics] = useState<TrendingTopic[]>([]);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState(false);

  // Restore the collapse preference so it sticks across visits.
  useEffect(() => {
    try { setCollapsed(localStorage.getItem(TRENDING_COLLAPSED_KEY) === "1"); } catch { /* no storage */ }
  }, []);
  const toggleCollapsed = () => setCollapsed(prev => {
    const next = !prev;
    try { localStorage.setItem(TRENDING_COLLAPSED_KEY, next ? "1" : "0"); } catch { /* no storage */ }
    return next;
  });

  useEffect(() => {
    api(`${SERVER}/api/trending`)
      .then(r => r.json())
      .then(d => { setTopics(d.topics ?? []); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  if (!loading && topics.length === 0) return null;

  return (
    <div className="border-b border-gray-200 dark:border-gray-800 px-4 md:px-6 py-4 shrink-0">
      <button
        type="button"
        onClick={toggleCollapsed}
        aria-expanded={!collapsed}
        className={`group flex w-full items-center gap-2 ${collapsed ? "" : "mb-3"}`}
      >
        <svg viewBox="0 0 16 16" fill="currentColor" className="h-3 w-3 text-orange-700 dark:text-orange-400">
          <path d="M7.557 2.066A1 1 0 0 1 8.75 3v2.316l2.387-.795A1 1 0 0 1 12.369 5.8l-1.134 3.401 2.01 2.009a1 1 0 0 1-.848 1.704l-2.758-.46-.92 2.302a1 1 0 0 1-1.856-.021l-.84-2.521L4.28 13.6a1 1 0 0 1-1.273-1.273l1.366-3.415-1.948-.974A1 1 0 0 1 3 6.25h2.316l-.795-2.387A1 1 0 0 1 5.8 2.631l2.401.803-.644-1.368Z" />
        </svg>
        <span className="text-[11px] font-bold uppercase tracking-widest text-orange-700 dark:text-orange-400">Trending Today</span>
        {!loading && topics.length > 0 && (
          <span className="rounded-full bg-orange-100 px-1.5 py-0.5 text-[10px] font-bold text-orange-700 dark:bg-orange-950/60 dark:text-orange-400">{topics.length}</span>
        )}
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"
          className={`ml-auto h-3.5 w-3.5 text-gray-400 transition-transform group-hover:text-gray-600 dark:text-gray-500 dark:group-hover:text-gray-300 ${collapsed ? "" : "rotate-90"}`}>
          <path fillRule="evenodd" d="M6.22 4.22a.75.75 0 0 1 1.06 0l3.25 3.25a.75.75 0 0 1 0 1.06L7.28 11.78a.75.75 0 0 1-1.06-1.06L8.94 8 6.22 5.28a.75.75 0 0 1 0-1.06Z" clipRule="evenodd" />
        </svg>
      </button>
      {!collapsed && (
      <div className="flex gap-3 overflow-x-auto pb-2 -mr-4 md:-mr-6 pr-4 md:pr-6 scrollbar-none">
        {loading ? (
          [1, 2, 3].map(i => (
            <div key={i} className="shimmer-track shrink-0 w-56 h-28 rounded-2xl border border-gray-200 bg-white shadow-card dark:border-gray-800 dark:bg-gray-900" />
          ))
        ) : (
          topics.map((t, i) => (
            <div key={i} className="shrink-0 w-56 flex flex-col justify-between gap-3 rounded-2xl border border-gray-200 bg-white p-3 shadow-card transition-all hover:-translate-y-0.5 hover:shadow-elevated dark:border-gray-800 dark:bg-gray-900">
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  {t.sourceUrl ? (
                    <a href={t.sourceUrl} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}
                      className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-widest text-gray-500 hover:text-orange-700 dark:text-gray-400 dark:hover:text-orange-400 transition-colors">
                      {t.source}
                      <svg viewBox="0 0 12 12" fill="currentColor" className="h-2.5 w-2.5 opacity-60">
                        <path d="M3.5 1a.5.5 0 0 0 0 1H8.3L1.15 9.15a.5.5 0 0 0 .7.7L9 2.7V7.5a.5.5 0 0 0 1 0v-6a.5.5 0 0 0-.5-.5h-6Z"/>
                      </svg>
                    </a>
                  ) : (
                    <span className="text-[10px] font-bold uppercase tracking-widest text-gray-500 dark:text-gray-400">{t.source}</span>
                  )}
                  <span className="rounded-full border border-brand-green/30 bg-brand-green/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-brand-green-ink dark:bg-brand-green/15 dark:text-brand-green">Official</span>
                </div>
                <p className="text-xs leading-relaxed text-gray-800 dark:text-gray-200">{t.proposition}</p>
              </div>
              <div className="space-y-1.5">
                <button
                  onClick={() => router.push(`/room/${t.roomName}`)}
                  className="w-full rounded-lg bg-orange-700 py-1.5 text-[11px] font-semibold text-white shadow-glow transition-colors hover:bg-orange-600"
                >
                  Join debate →
                </button>
                <button
                  onClick={() => onStartDebate(t.proposition)}
                  className="w-full rounded-lg py-1 text-[11px] font-medium text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300 transition-colors"
                >
                  Start separate room
                </button>
              </div>
            </div>
          ))
        )}
      </div>
      )}
    </div>
  );
}

// ─── Password Modal ─────────────────────────────────────────────────────────
function PasswordModal({ roomName, onConfirm, onCancel, error, submitting }: { roomName: string; onConfirm: (pw: string) => void; onCancel: () => void; error: string; submitting?: boolean }) {
  const [pw, setPw] = useState("");
  const [show, setShow] = useState(false);
  const trapRef = useFocusTrap<HTMLDivElement>();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div ref={trapRef} role="dialog" aria-modal="true" aria-labelledby="pw-modal-title" className="w-full max-w-sm rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-6 shadow-elevated animate-fadeInUp" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center gap-2">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5 text-gray-500 dark:text-gray-400">
            <path fillRule="evenodd" d="M10 1a4.5 4.5 0 0 0-4.5 4.5V9H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-.5V5.5A4.5 4.5 0 0 0 10 1Zm3 8V5.5a3 3 0 1 0-6 0V9h6Zm-5 2a1 1 0 1 1 2 0v3a1 1 0 1 1-2 0v-3Z" clipRule="evenodd" />
          </svg>
          <h2 id="pw-modal-title" className="font-display text-base font-bold text-gray-900 dark:text-white">Private room</h2>
        </div>
        <p className="mb-4 text-sm text-gray-600 dark:text-gray-400"><span className="font-medium text-gray-800 dark:text-gray-200">#{roomName}</span> requires a password.</p>
        <div className="relative mb-1">
          <input autoFocus type={show ? "text" : "password"} value={pw}
            onChange={(e) => setPw(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && pw) onConfirm(pw); if (e.key === "Escape") onCancel(); }}
            placeholder="Enter password"
            className="w-full rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-2 pr-10 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
          <button type="button" onClick={() => setShow(v => !v)} aria-label={show ? "Hide password" : "Show password"} aria-pressed={show} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
              {show ? <path d="M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" /> : <path fillRule="evenodd" d="M3.28 2.22a.75.75 0 0 0-1.06 1.06l14.5 14.5a.75.75 0 1 0 1.06-1.06L3.28 2.22Z" clipRule="evenodd" />}
            </svg>
          </button>
        </div>
        {error && <p className="mb-3 text-xs text-red-600 dark:text-red-400">{error}</p>}
        <div className="mt-4 flex gap-2">
          <button onClick={onCancel} className="flex-1 rounded-xl border border-gray-300 dark:border-gray-700 py-2 text-sm font-semibold text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors">Cancel</button>
          <button onClick={() => pw && onConfirm(pw)} disabled={!pw || submitting} className="flex-1 rounded-xl bg-orange-700 py-2 text-sm font-semibold text-white shadow-glow hover:bg-orange-600 disabled:opacity-40 transition-colors">{submitting ? "Joining…" : "Join"}</button>
        </div>
      </div>
    </div>
  );
}

// ─── Create Room Modal ──────────────────────────────────────────────────────
function CreateRoomModal({ userId, onClose, onCreate, initialProposition }: { userId: string; onClose: () => void; onCreate: (name: string) => void; initialProposition?: string }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [proposition, setProposition] = useState(initialProposition ?? "");
  const [matchedRoom, setMatchedRoom] = useState<{ name: string; proposition: string; _count: { members: number } } | null>(null);
  const [dismissedMatch, setDismissedMatch] = useState(false);

  useEffect(() => { if (initialProposition) { setProposition(initialProposition); setDismissedMatch(false); } }, [initialProposition]);

  useEffect(() => {
    setDismissedMatch(false);
    if (proposition.trim().length < 5) { setMatchedRoom(null); return; }
    const t = setTimeout(async () => {
      try {
        const r = await api(`${SERVER}/api/rooms/match?proposition=${encodeURIComponent(proposition.trim())}`);
        const d = await r.json();
        setMatchedRoom(d.room ?? null);
      } catch { setMatchedRoom(null); }
    }, 600);
    return () => clearTimeout(t);
  }, [proposition]);

  const [stances, setStances] = useState<string[]>([]);
  const [isOpinionated, setIsOpinionated] = useState(false);
  const [stanceCooldown, setStanceCooldown] = useState(0);
  const [isPrivate, setIsPrivate] = useState(false);
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [maxMembers, setMaxMembers] = useState("");
  const [aiPersona, setAiPersona] = useState("");
  const [isFishbowl, setIsFishbowl] = useState(false);
  const [fishbowlSeats, setFishbowlSeats] = useState(4);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const trapRef = useFocusTrap<HTMLDivElement>();

  // Escape closes the dialog, matching the other modals.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true); setError("");
    try {
      const cleanStances = stances.map(s => s.trim()).filter(Boolean);
      const res = await api(`${SERVER}/api/rooms`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(), proposition: proposition.trim() || undefined,
          stances: cleanStances.length > 0 ? cleanStances : undefined,
          isOpinionated, stanceCooldown: stanceCooldown > 0 ? stanceCooldown : undefined,
          isPrivate, password: isPrivate ? password : undefined,
          maxMembers: maxMembers ? parseInt(maxMembers) : undefined,
          creatorId: userId, aiPersona: aiPersona.trim() || undefined,
          isFishbowl, fishbowlSeats: isFishbowl ? fishbowlSeats : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Failed to create debate."); return; }
      onCreate(data.name);
    } catch { setError("Could not reach server."); } finally { setCreating(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div ref={trapRef} role="dialog" aria-modal="true" aria-labelledby="create-room-title" className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-6 shadow-elevated animate-fadeInUp max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="mb-5 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5 text-orange-700 dark:text-orange-400">
              <path fillRule="evenodd" d="M10 2a1 1 0 0 1 .894.553l2.991 5.994 6.61.961a1 1 0 0 1 .554 1.706l-4.783 4.664 1.128 6.587a1 1 0 0 1-1.451 1.054L10 20.573l-5.943 3.126a1 1 0 0 1-1.45-1.054l1.128-6.587L-.05 11.214a1 1 0 0 1 .554-1.706l6.61-.961L9.106 2.553A1 1 0 0 1 10 2Z" clipRule="evenodd" />
            </svg>
            <h2 id="create-room-title" className="font-display text-base font-bold text-gray-900 dark:text-white">Start a Debate</h2>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5"><path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" /></svg>
          </button>
        </div>
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-gray-600 dark:text-gray-400">Proposition <span className="text-gray-500 dark:text-gray-400">(optional)</span></label>
            <textarea autoFocus value={proposition} onChange={e => setProposition(e.target.value)} placeholder="e.g. AI will replace most jobs by 2035" maxLength={300} rows={2}
              className="w-full resize-none rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
            <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">The statement being debated. Participants take FOR or AGAINST positions.</p>
            {matchedRoom && !dismissedMatch && (
              <div className="mt-2 flex items-start gap-2.5 rounded-lg border border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/50 px-3 py-2.5">
                <svg viewBox="0 0 20 20" fill="currentColor" className="mt-0.5 h-4 w-4 shrink-0 text-orange-700 dark:text-orange-400">
                  <path fillRule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495ZM10 5a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 10 5Zm0 9a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z" clipRule="evenodd" />
                </svg>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">This debate already exists</p>
                  <p className="mt-0.5 text-[11px] text-gray-600 dark:text-gray-400">
                    {/* A trending match is "tr-<slug>"; show the debate, not the id. */}
                    <span className="text-gray-700 dark:text-gray-300">{roomLabel(matchedRoom.name, { proposition: (matchedRoom as any).proposition })}</span>
                    {" · "}{matchedRoom._count.members} member{matchedRoom._count.members !== 1 ? "s" : ""}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button type="button" onClick={() => { onClose(); router.push(`/room/${matchedRoom.name}`); }}
                      className="rounded-md bg-orange-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-orange-600 transition-colors">
                      Join existing
                    </button>
                    <button type="button" onClick={() => setDismissedMatch(true)}
                      className="rounded-md px-2.5 py-1 text-[11px] font-medium text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300 transition-colors">
                      Continue anyway
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Custom stances */}
          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 p-3">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-medium text-gray-700 dark:text-gray-300">Custom stances <span className="text-gray-500 dark:text-gray-400">(optional)</span></p>
              {stances.length < 6 && (
                <button type="button" onClick={() => setStances(prev => [...prev, ""])}
                  className="text-[11px] font-semibold text-orange-700 dark:text-orange-400 hover:text-orange-600 transition-colors">+ Add stance</button>
              )}
            </div>
            {stances.length === 0 && (
              <p className="text-[11px] text-gray-500 dark:text-gray-400">Leave empty for the default FOR / AGAINST.</p>
            )}
            {stances.map((s, i) => (
              <div key={i} className="mb-1.5 flex gap-1.5">
                <input value={s} onChange={e => setStances(prev => prev.map((x, j) => j === i ? e.target.value : x))}
                  maxLength={40} placeholder={`Stance ${i + 1}`}
                  className="flex-1 rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-1.5 text-sm text-gray-900 dark:text-gray-100 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
                <button type="button" onClick={() => setStances(prev => prev.filter((_, j) => j !== i))}
                  className="rounded-lg px-2 text-gray-500 dark:text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors">
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4">
                    <path d="M5.28 4.22a.75.75 0 0 0-1.06 1.06L6.94 8l-2.72 2.72a.75.75 0 1 0 1.06 1.06L8 9.06l2.72 2.72a.75.75 0 1 0 1.06-1.06L9.06 8l2.72-2.72a.75.75 0 0 0-1.06-1.06L8 6.94 5.28 4.22Z" />
                  </svg>
                </button>
              </div>
            ))}
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-gray-600 dark:text-gray-400">Debate name <span className="text-red-600 dark:text-red-400">*</span></label>
            <input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. ai-jobs-debate" maxLength={40}
              className="w-full rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
          </div>
          {!isFishbowl && (
            <div>
              <label className="mb-1.5 block text-xs font-medium text-gray-600 dark:text-gray-400">Max participants <span className="text-gray-500 dark:text-gray-400">(optional)</span></label>
              <input type="number" value={maxMembers} onChange={e => setMaxMembers(e.target.value)} placeholder="Unlimited" min={2} max={500}
                className="w-full rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
            </div>
          )}

          {/* Fishbowl toggle */}
          <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/50 px-4 py-3">
            <div>
              <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Fishbowl debate</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">Limited debate seats — everyone else watches as a spectator</p>
            </div>
            <button type="button" onClick={() => setIsFishbowl(v => !v)}
              className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${isFishbowl ? "bg-brand-green" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${isFishbowl ? "translate-x-5" : "translate-x-0"}`} />
            </button>
          </div>
          {isFishbowl && (
            <div className="flex items-center gap-3 rounded-xl border border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/50 px-4 py-3">
              <div className="flex-1">
                <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Debate seats</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">How many people can actively participate (2–20)</p>
              </div>
              <input
                type="number"
                value={fishbowlSeats}
                onChange={e => setFishbowlSeats(Math.min(20, Math.max(2, parseInt(e.target.value) || 2)))}
                min={2} max={20}
                className="w-16 rounded-lg bg-gray-200 dark:bg-gray-700 px-2 py-1.5 text-sm text-center text-gray-900 dark:text-gray-100 outline-none ring-1 ring-gray-300 dark:ring-gray-600 focus:ring-brand-green"
              />
            </div>
          )}

          {/* Opinionated toggle */}
          <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/50 px-4 py-3">
            <div>
              <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Opinionated chat</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">Subjective discussion — no Grounds Score impact</p>
            </div>
            <button type="button" onClick={() => setIsOpinionated(v => !v)}
              className={`relative h-6 w-11 rounded-full transition-colors ${isOpinionated ? "bg-brand-green" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${isOpinionated ? "translate-x-5" : "translate-x-0"}`} />
            </button>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/50 px-4 py-3">
            <div>
              <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Stance cooldown <span className="text-gray-500 dark:text-gray-400">(seconds)</span></p>
              <p className="text-xs text-gray-500 dark:text-gray-400">How long before participants can switch stances (0 = off)</p>
            </div>
            <input
              type="number"
              value={stanceCooldown}
              onChange={e => setStanceCooldown(Math.max(0, Math.round(parseFloat(e.target.value) || 0)))}
              min={0} max={3600}
              className="w-16 rounded-lg bg-gray-200 dark:bg-gray-700 px-2 py-1.5 text-sm text-center text-gray-900 dark:text-gray-100 outline-none ring-1 ring-gray-300 dark:ring-gray-600 focus:ring-brand-green"
            />
          </div>

          <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/50 px-4 py-3">
            <div><p className="text-sm font-medium text-gray-800 dark:text-gray-200">Private</p><p className="text-xs text-gray-500 dark:text-gray-400">Requires a password</p></div>
            <button type="button" onClick={() => { setIsPrivate(v => !v); setPassword(""); }}
              className={`relative h-6 w-11 rounded-full transition-colors ${isPrivate ? "bg-brand-green" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${isPrivate ? "translate-x-5" : "translate-x-0"}`} />
            </button>
          </div>
          {isPrivate && (
            <div>
              <label className="mb-1.5 block text-xs font-medium text-gray-600 dark:text-gray-400">Password <span className="text-red-600 dark:text-red-400">*</span></label>
              <div className="relative">
                <input type={showPw ? "text" : "password"} value={password} onChange={e => setPassword(e.target.value)} placeholder="Set a password" maxLength={100}
                  className="w-full rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-2 pr-10 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
                <button type="button" onClick={() => setShowPw(v => !v)} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300">
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                    {showPw ? <path d="M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" /> : <path fillRule="evenodd" d="M3.28 2.22a.75.75 0 0 0-1.06 1.06l14.5 14.5a.75.75 0 1 0 1.06-1.06L3.28 2.22Z" clipRule="evenodd" />}
                  </svg>
                </button>
              </div>
            </div>
          )}
          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 p-3">
            <div className="mb-2 flex items-center gap-2">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4 text-orange-700 dark:text-orange-400 shrink-0">
                <path d="M11.983 1.907a.75.75 0 0 0-1.292-.657l-8.5 9.5A.75.75 0 0 0 2.75 12h6.572l-1.305 6.093a.75.75 0 0 0 1.292.657l8.5-9.5A.75.75 0 0 0 17.25 8h-6.572l1.305-6.093Z" />
              </svg>
              <span className="text-xs font-medium text-gray-700 dark:text-gray-300">AI moderator persona <span className="text-gray-500 dark:text-gray-400">(optional)</span></span>
            </div>
            <textarea value={aiPersona} onChange={e => setAiPersona(e.target.value)} maxLength={500} rows={2}
              placeholder={"e.g. A rigorous Socratic moderator who demands evidence for every claim."}
              className="w-full resize-none rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
            <p className="mt-1.5 text-[11px] text-gray-500 dark:text-gray-400">The AI fact-checker&apos;s personality. It will evaluate claims and award credibility scores.</p>
          </div>
          {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
          <div className="flex gap-2 pt-1">
            <button type="button" onClick={onClose} className="flex-1 rounded-xl border border-gray-300 dark:border-gray-700 py-2 text-sm font-semibold text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors">Cancel</button>
            <button type="submit" disabled={!name.trim() || (isPrivate && !password) || creating}
              className="flex-1 rounded-xl bg-orange-700 py-2 text-sm font-semibold text-white shadow-glow hover:bg-orange-600 disabled:opacity-40 transition-colors">
              {creating ? "Starting…" : "Start debate"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ─── Debate Board Panel ──────────────────────────────────────────────────────
interface BrowseRoom {
  id: string;
  name: string;
  description: string | null;
  proposition: string | null;
  isPrivate: boolean;
  creatorId: string | null;
  joined: boolean;
  isFishbowl: boolean;
  fishbowlSeats: number | null;
  participantCount: number;
  createdAt: string;
  _count: { messages: number; members: number };
}

type SortKey = "trending" | "active" | "members" | "newest";
type TypeFilter = "all" | "official" | "fishbowl" | "private";

function BrowseRooms({ userId, onJoined, onCreateClick, onMenuClick }: { userId: string; onJoined: () => void; onCreateClick: (proposition?: string) => void; onMenuClick?: () => void }) {
  const router = useRouter();
  const [rooms, setRooms] = useState<BrowseRoom[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortKey>("trending");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [authRoom, setAuthRoom] = useState<BrowseRoom | null>(null);
  const [authError, setAuthError] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [joining, setJoining] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<{ id: string; msg: string } | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    api(`${SERVER}/api/rooms/browse?userId=${userId}`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error("bad status")))
      .then(data => { setRooms(Array.isArray(data) ? data : []); setLoading(false); })
      .catch(() => { setLoadError(true); setLoading(false); });
  }, [userId]);

  useEffect(() => { load(); }, [load]);

  async function joinRoom(room: BrowseRoom) {
    if (room.isPrivate) { setAuthRoom(room); setAuthError(""); return; }
    setJoining(room.id);
    setJoinError(null);
    try {
      const res = await api(`${SERVER}/api/rooms/${room.name}/join`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setJoinError({ id: room.id, msg: d.error ?? "Couldn't join this room." });
        return;
      }
      onJoined();
      router.push(`/room/${room.name}`);
    } catch {
      setJoinError({ id: room.id, msg: "Couldn't reach the server." });
    } finally {
      setJoining(null);
    }
  }

  async function joinPrivate(password: string) {
    if (!authRoom) return;
    setAuthSubmitting(true);
    setAuthError("");
    try {
      const res = await api(`${SERVER}/api/rooms/${authRoom.name}/auth`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password, userId }),
      });
      const { ok, error, code } = await res.json().catch(() => ({ ok: false }));
      // A right password into a full room isn't an incorrect one.
      if (code === "room_full" || res.status === 429) { setAuthError(error ?? "Couldn't join this room."); return; }
      if (ok) {
        sessionStorage.setItem(`room-pw:${authRoom.name}`, password);
        setAuthRoom(null);
        onJoined();
        router.push(`/room/${authRoom.name}`);
      } else {
        setAuthError("Incorrect password.");
      }
    } catch {
      setAuthError("Could not reach the server.");
    } finally {
      setAuthSubmitting(false);
    }
  }

  const filtered = rooms
    .filter(r => {
      const q = search.toLowerCase();
      const textMatch = !q || r.name.toLowerCase().includes(q) || r.description?.toLowerCase().includes(q) || r.proposition?.toLowerCase().includes(q);
      if (!textMatch) return false;
      if (typeFilter === "official") return r.name.startsWith("tr-");
      if (typeFilter === "fishbowl") return r.isFishbowl;
      if (typeFilter === "private") return r.isPrivate;
      return true;
    })
    .sort((a, b) => {
      if (sort === "trending") {
        const aT = a.name.startsWith("tr-") ? 1 : 0;
        const bT = b.name.startsWith("tr-") ? 1 : 0;
        if (aT !== bT) return bT - aT;
        return b._count.members - a._count.members;
      }
      if (sort === "active") return b._count.messages - a._count.messages;
      if (sort === "members") return b._count.members - a._count.members;
      if (sort === "newest") return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      return 0;
    });

  return (
    <div className="flex flex-1 flex-col min-w-0">
      {/* Header */}
      <div className="flex min-h-14 items-center gap-2 border-b border-gray-200 dark:border-gray-800 px-3 md:px-6 pt-safe">
        <button aria-label="Open menu" className="md:hidden rounded-lg p-1.5 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800" onClick={onMenuClick}>
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5">
            <path fillRule="evenodd" d="M2 4.75A.75.75 0 0 1 2.75 4h14.5a.75.75 0 0 1 0 1.5H2.75A.75.75 0 0 1 2 4.75Zm0 10.5a.75.75 0 0 1 .75-.75h14.5a.75.75 0 0 1 0 1.5H2.75a.75.75 0 0 1-.75-.75ZM2 10a.75.75 0 0 1 .75-.75h7.5a.75.75 0 0 1 0 1.5h-7.5A.75.75 0 0 1 2 10Z" clipRule="evenodd" />
          </svg>
        </button>
        <h1 className="font-display text-base md:text-2xl font-bold tracking-tight text-gray-900 dark:text-white">Common Grounds</h1>
        <div className="ml-auto flex items-center gap-2">
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search debates…" aria-label="Search debates"
            className="w-32 sm:w-52 rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-1.5 text-xs text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 outline-none ring-1 ring-gray-300 dark:ring-gray-700 focus:ring-brand-green" />
          <button onClick={() => onCreateClick()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-orange-700 px-3 md:px-4 py-1.5 text-xs font-semibold text-white shadow-glow transition-colors hover:bg-orange-600">
            <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4"><path d="M10 4a.75.75 0 0 1 .75.75v4.5h4.5a.75.75 0 0 1 0 1.5h-4.5v4.5a.75.75 0 0 1-1.5 0v-4.5h-4.5a.75.75 0 0 1 0-1.5h4.5v-4.5A.75.75 0 0 1 10 4Z" /></svg>
            <span className="hidden sm:inline">Start debate</span>
          </button>
        </div>
      </div>

      {/* Filter / sort bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 dark:border-gray-800 px-3 md:px-6 py-2 shrink-0">
        {/* Sort pills */}
        <div className="flex items-center gap-1.5">
          {([ ["trending", "Trending"], ["active", "Active"], ["members", "Members"], ["newest", "Newest"] ] as [SortKey, string][]).map(([key, label]) => (
            <button key={key} onClick={() => setSort(key)} aria-pressed={sort === key}
              className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                sort === key
                  ? "bg-brand-green-ink text-white"
                  : "border border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800/50"
              }`}>
              {label}
            </button>
          ))}
        </div>
        {/* Divider */}
        <div className="h-4 w-px bg-gray-200 dark:bg-gray-800" />
        {/* Type filters */}
        <div className="flex items-center gap-1.5">
          {([ ["all", "All"], ["official", "Official"], ["fishbowl", "Fishbowl"], ["private", "Private"] ] as [TypeFilter, string][]).map(([key, label]) => (
            <button key={key} onClick={() => setTypeFilter(key)} aria-pressed={typeFilter === key}
              className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                typeFilter === key
                  ? "bg-brand-green-ink text-white"
                  : "border border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800/50"
              }`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <TrendingStrip onStartDebate={(p) => onCreateClick(p)} />

      {/* Room list */}
      <div className="flex-1 overflow-y-auto p-6">
        {loading ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {[0, 1, 2, 3, 4, 5].map(i => (
              <div key={i} className="shimmer-track h-40 rounded-2xl border border-gray-200 bg-white shadow-card dark:border-gray-800 dark:bg-gray-900" />
            ))}
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-center justify-center py-16 text-center animate-fadeIn">
            <div className="grid h-14 w-14 place-items-center rounded-2xl bg-red-100 text-red-500 dark:bg-red-950/40 dark:text-red-400">
              <svg viewBox="0 0 20 20" fill="currentColor" className="h-7 w-7"><path fillRule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.515 2.625H3.72c-1.345 0-2.188-1.458-1.515-2.625L8.485 2.495ZM10 5a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 10 5Zm0 9a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z" clipRule="evenodd" /></svg>
            </div>
            <p className="mt-4 font-display text-base font-bold text-gray-900 dark:text-white">Couldn&rsquo;t load debates</p>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">Something went wrong reaching the server.</p>
            <button onClick={() => load()}
              className="mt-4 inline-flex items-center gap-2 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-semibold text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800/50">
              Try again
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center animate-fadeIn">
            <div className="grid h-14 w-14 place-items-center rounded-2xl bg-gray-100 dark:bg-gray-800">
              <svg viewBox="0 0 20 20" fill="currentColor" className="h-7 w-7 text-gray-400 dark:text-gray-500">
                <path fillRule="evenodd" d="M9 3.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2 9a7 7 0 1 1 12.452 4.391l3.328 3.329a.75.75 0 1 1-1.06 1.06l-3.329-3.328A7 7 0 0 1 2 9Z" clipRule="evenodd" />
              </svg>
            </div>
            <p className="mt-4 font-display text-base font-bold text-gray-900 dark:text-white">{(search.trim() || typeFilter !== "all") ? "No debates match your filters" : "No debates found"}</p>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">{(search.trim() || typeFilter !== "all") ? "Try widening your search, or start your own." : "Be the first — start a debate."}</p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {(search.trim() || typeFilter !== "all") && (
                <button onClick={() => { setSearch(""); setTypeFilter("all"); }}
                  className="inline-flex items-center gap-2 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-semibold text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800/50">
                  Clear filters
                </button>
              )}
              <button onClick={() => onCreateClick()}
                className="inline-flex items-center gap-2 rounded-xl bg-orange-700 px-4 py-2.5 text-sm font-semibold text-white shadow-glow transition-colors hover:bg-orange-600">
                <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4"><path d="M10 4a.75.75 0 0 1 .75.75v4.5h4.5a.75.75 0 0 1 0 1.5h-4.5v4.5a.75.75 0 0 1-1.5 0v-4.5h-4.5a.75.75 0 0 1 0-1.5h4.5v-4.5A.75.75 0 0 1 10 4Z" /></svg>
                Start a debate
              </button>
            </div>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map(room => {
              const isTrending = room.name.startsWith("tr-");
              return (
              // Official/trending rooms look like any other room — only the badge carries color.
              <div key={room.id} className="flex flex-col gap-3 rounded-2xl border border-gray-200 bg-white p-4 shadow-card transition-all hover:-translate-y-0.5 hover:shadow-elevated dark:border-gray-800 dark:bg-gray-900">
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 shrink-0 text-gray-400 dark:text-gray-500">
                    {isTrending ? (
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                        <path d="M15.98 1.804a1 1 0 0 0-1.96 0l-.24 1.192a1 1 0 0 1-.784.785l-1.192.238a1 1 0 0 0 0 1.962l1.192.238a1 1 0 0 1 .785.785l.238 1.192a1 1 0 0 0 1.962 0l.238-1.192a1 1 0 0 1 .785-.785l1.192-.238a1 1 0 0 0 0-1.962l-1.192-.238a1 1 0 0 1-.785-.785l-.238-1.192ZM6.949 5.684a1 1 0 0 0-1.898 0l-.683 2.051a1 1 0 0 1-.633.633l-2.051.683a1 1 0 0 0 0 1.898l2.051.684a1 1 0 0 1 .633.632l.683 2.051a1 1 0 0 0 1.898 0l.683-2.051a1 1 0 0 1 .633-.633l2.051-.683a1 1 0 0 0 0-1.898l-2.051-.683a1 1 0 0 1-.633-.633L6.95 5.684ZM13.949 13.684a1 1 0 0 0-1.898 0l-.184.551a1 1 0 0 1-.632.633l-.551.183a1 1 0 0 0 0 1.898l.551.184a1 1 0 0 1 .633.632l.183.551a1 1 0 0 0 1.898 0l.184-.551a1 1 0 0 1 .632-.632l.551-.184a1 1 0 0 0 0-1.898l-.551-.183a1 1 0 0 1-.633-.633l-.183-.551Z" />
                      </svg>
                    ) : room.isFishbowl ? (
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                        <path d="M10 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM1.49 15.326a.78.78 0 0 1-.358-.442 3 3 0 0 1 4.308-3.516 6.484 6.484 0 0 0-1.905 3.959c-.023.222-.014.442.025.654a4.97 4.97 0 0 1-2.07-.655ZM16.44 15.98a4.97 4.97 0 0 0 2.07-.654.78.78 0 0 0 .357-.442 3 3 0 0 0-4.308-3.517 6.484 6.484 0 0 1 1.907 3.96 2.32 2.32 0 0 1-.026.654ZM18 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM5.304 16.19a.844.844 0 0 1-.277-.71 5 5 0 0 1 9.947 0 .843.843 0 0 1-.277.71A6.975 6.975 0 0 1 10 18a6.974 6.974 0 0 1-4.696-1.81Z" />
                      </svg>
                    ) : room.isPrivate ? (
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                        <path fillRule="evenodd" d="M10 1a4.5 4.5 0 0 0-4.5 4.5V9H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-.5V5.5A4.5 4.5 0 0 0 10 1Zm3 8V5.5a3 3 0 1 0-6 0V9h6Zm-5 2a1 1 0 1 1 2 0v3a1 1 0 1 1-2 0v-3Z" clipRule="evenodd" />
                      </svg>
                    ) : (
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                        <path fillRule="evenodd" d="M10 2a1 1 0 0 1 .894.553l2.991 5.994 6.61.961a1 1 0 0 1 .554 1.706l-4.783 4.664 1.128 6.587a1 1 0 0 1-1.451 1.054L10 20.573l-5.943 3.126a1 1 0 0 1-1.45-1.054l1.128-6.587L-.05 11.214a1 1 0 0 1 .554-1.706l6.61-.961L9.106 2.553A1 1 0 0 1 10 2Z" clipRule="evenodd" />
                      </svg>
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    {isTrending ? (
                      <>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 line-clamp-2 leading-snug">{room.proposition}</p>
                        </div>
                        <span className="mt-1 inline-block rounded-full border border-brand-green/30 bg-brand-green/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-brand-green-ink dark:bg-brand-green/15 dark:text-brand-green">Official · Trending</span>
                      </>
                    ) : (
                      <>
                        <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">{room.name}</p>
                        {room.proposition ? (
                          <p className="mt-0.5 text-xs text-gray-600 dark:text-gray-300 line-clamp-2 italic">&ldquo;{room.proposition}&rdquo;</p>
                        ) : room.description ? (
                          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 line-clamp-2">{room.description}</p>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-3 text-[11px] text-gray-500 dark:text-gray-400">
                  {room.isFishbowl && room.fishbowlSeats ? (
                    <span className="text-gray-600 dark:text-gray-300">{room.participantCount}/{room.fishbowlSeats} seats</span>
                  ) : (
                    <span>{room._count.members} participant{room._count.members !== 1 ? "s" : ""}</span>
                  )}
                  <span>{room._count.messages} message{room._count.messages !== 1 ? "s" : ""}</span>
                  {room.isFishbowl && <span className="rounded-full bg-gray-100 dark:bg-gray-800 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-gray-600 dark:text-gray-300">Fishbowl</span>}
                </div>
                <button
                  onClick={() => room.joined ? router.push(`/room/${room.name}`) : joinRoom(room)}
                  disabled={joining === room.id}
                  className={`w-full rounded-xl py-1.5 text-xs font-semibold transition-colors active:scale-[0.99] motion-reduce:active:scale-100 ${
                    room.joined
                      ? "bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700"
                      : room.isFishbowl && room.fishbowlSeats && room.participantCount >= room.fishbowlSeats
                      ? "bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700"
                      : "bg-orange-700 text-white shadow-glow hover:bg-orange-600"
                  } disabled:opacity-40`}>
                  {joining === room.id ? "Joining…" : room.joined ? "Enter debate"
                    : room.isFishbowl && room.fishbowlSeats && room.participantCount >= room.fishbowlSeats
                    ? "Watch debate"
                    : room.isPrivate ? "Join (private)" : "Join debate"}
                </button>
                {joinError?.id === room.id && (
                  <p className="text-[11px] text-red-600 dark:text-red-400">{joinError.msg}</p>
                )}
              </div>
            );
            })}
          </div>
        )}
      </div>

      {authRoom && (
        <PasswordModal roomName={authRoom.name} error={authError} submitting={authSubmitting}
          onConfirm={joinPrivate} onCancel={() => { setAuthRoom(null); setAuthError(""); }} />
      )}
    </div>
  );
}

// ─── Main Lobby ─────────────────────────────────────────────────────────────
export default function LobbyPage() {
  const { data: session, status } = useSession({ required: true, onUnauthenticated() { router.push("/"); } });
  const router = useRouter();

  const [showCreate, setShowCreate] = useState(false);
  const [pendingProposition, setPendingProposition] = useState("");
  const [sidebarKey, setSidebarKey] = useState(0);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  function openCreate(proposition?: string) {
    setPendingProposition(proposition ?? "");
    setShowCreate(true);
  }

  const userId: string = (session?.user as any)?.id ?? "";

  if (status === "loading") return (
    <main className="flex h-full items-center justify-center bg-gray-50 dark:bg-gray-950">
      <div className="shimmer-track h-24 w-64 rounded-2xl border border-gray-200 bg-white shadow-card dark:border-gray-800 dark:bg-gray-900" />
    </main>
  );

  return (
    <div className="flex h-full overflow-hidden bg-gray-50 dark:bg-gray-950 text-gray-900 dark:text-gray-100">
      <Sidebar key={sidebarKey} mobileOpen={mobileSidebarOpen} onMobileClose={() => setMobileSidebarOpen(false)} />

      <BrowseRooms
        userId={userId}
        onJoined={() => setSidebarKey(k => k + 1)}
        onCreateClick={openCreate}
        onMenuClick={() => setMobileSidebarOpen(true)}
      />

      {showCreate && (
        <CreateRoomModal
          userId={userId}
          initialProposition={pendingProposition}
          onClose={() => { setShowCreate(false); setPendingProposition(""); }}
          onCreate={(name) => { setSidebarKey(k => k + 1); router.push(`/room/${name}`); }}
        />
      )}
    </div>
  );
}
