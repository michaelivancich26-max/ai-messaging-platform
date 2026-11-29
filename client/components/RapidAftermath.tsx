"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";

const SERVER = process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:3001";

type Stance = "agree" | "disagree";
interface Before { stance: string; confidence: number | null }

// Same four answers, same order, as the deck — this is the deck card again,
// asked after you've argued it.
const CHOICES: { stance: Stance; confidence: number; label: string }[] = [
  { stance: "disagree", confidence: 2, label: "Strongly disagree" },
  { stance: "disagree", confidence: 1, label: "Disagree" },
  { stance: "agree", confidence: 1, label: "Agree" },
  { stance: "agree", confidence: 2, label: "Strongly agree" },
];

// What's on record now — before the round, or the answer already given here
// if they've come back to it.
function describe(b: Before): string {
  if (b.stance === "skip") return "no view";
  return `${b.confidence === 2 ? "strongly " : ""}${b.stance === "agree" ? "agree" : "disagree"}`;
}

// "Did that move you?" — the question the round exists to ask. The answer is
// written as a BeliefChange tagged with this room, which is how the site knows
// whether debating here changes anyone's mind.
export default function RapidAftermath({ roomName }: { roomName: string }) {
  const [proposition, setProposition] = useState<{ id: string; text: string } | null>(null);
  const [before, setBefore] = useState<Before | null>(null);
  const [saved, setSaved] = useState<"moved" | "held" | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let live = true;
    api(`${SERVER}/api/rapid/aftermath/${encodeURIComponent(roomName)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live || !d?.proposition) return;
        setProposition(d.proposition);
        setBefore(d.before ?? null);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [roomName]);

  if (!proposition) return null;

  async function answer(stance: Stance, confidence: number) {
    if (!proposition || sending) return;
    const unchanged = before?.stance === stance && before?.confidence === confidence;
    setSending(true);
    try {
      await api(`${SERVER}/api/deck/position`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ propositionId: proposition.id, stance, confidence, roomName }),
      });
      setSaved(unchanged ? "held" : "moved");
    } catch { /* leave the choices up so they can try again */ }
    finally { setSending(false); }
  }

  if (saved) {
    return (
      <div className="rounded-xl bg-gray-50 px-4 py-3 text-xs text-gray-600 ring-1 ring-gray-200 dark:bg-gray-800/60 dark:text-gray-300 dark:ring-gray-700">
        {saved === "moved"
          ? "Noted — your position moved. That's the point of the place."
          : "Noted — you held your ground."}
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-xl px-4 py-3 text-left ring-1 ring-gray-200 dark:ring-gray-800">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-500">Where do you stand now?</p>
      <p className="text-sm font-medium leading-snug text-gray-900 dark:text-gray-100">&ldquo;{proposition.text}&rdquo;</p>
      {before && <p className="text-[11px] text-gray-500 dark:text-gray-400">On record: {describe(before)}.</p>}
      <div className="grid grid-cols-2 gap-1.5 pt-1">
        {CHOICES.map((c) => {
          const was = before?.stance === c.stance && before?.confidence === c.confidence;
          return (
            <button key={c.label} disabled={sending} onClick={() => answer(c.stance, c.confidence)}
              className={`rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition-colors disabled:opacity-50 ${
                c.stance === "agree"
                  ? "border-emerald-500/40 text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950/40"
                  : "border-rose-500/40 text-rose-700 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
              } ${was ? "ring-2 ring-offset-1 ring-gray-400 dark:ring-gray-500 dark:ring-offset-gray-900" : ""}`}>
              {c.label}{was ? " · same" : ""}
            </button>
          );
        })}
      </div>
    </div>
  );
}
