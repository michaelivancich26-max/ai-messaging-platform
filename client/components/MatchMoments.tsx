"use client";

// A round's named moments — "Comeback from 22%", "Clutch", "Upset",
// "Flawless", "Landslide" — as title cards. The server decides them when the
// round is settled (computeMatchMoments); this only shows them. They describe
// the round, not the viewer, so they read the same for winner, loser and
// spectator.

export interface Moment { key: string; title: string; detail: string }

const TONE: Record<string, string> = {
  comeback:  "from-orange-500 to-rose-500",
  clutch:    "from-amber-500 to-orange-600",
  upset:     "from-fuchsia-500 to-violet-600",
  flawless:  "from-emerald-500 to-teal-600",
  landslide: "from-sky-500 to-indigo-600",
};

export default function MatchMoments({ moments, size = "lg" }: { moments?: Moment[] | null; size?: "lg" | "sm" }) {
  if (!moments || moments.length === 0) return null;
  const [lead, ...rest] = moments;
  if (size === "sm") {
    return (
      <div className="flex flex-wrap gap-1.5">
        {moments.map((m) => (
          <span key={m.key} title={m.detail}
            className={`rounded-full bg-gradient-to-r px-2.5 py-0.5 text-[11px] font-black uppercase tracking-wider text-white ${TONE[m.key] ?? "from-gray-500 to-gray-700"}`}>
            {m.title}
          </span>
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-1.5" aria-label="Moments from this round">
      {/* The headline moment, big. */}
      <div className={`rounded-xl bg-gradient-to-r px-4 py-2.5 text-white shadow-lg motion-safe:animate-momentIn ${TONE[lead.key] ?? "from-gray-500 to-gray-700"}`}>
        <p className="font-display text-lg font-black uppercase leading-tight tracking-wider">{lead.title}</p>
        <p className="text-[11px] font-medium opacity-90">{lead.detail}</p>
      </div>
      {rest.length > 0 && (
        <div className="flex flex-wrap justify-center gap-1.5">
          {rest.map((m, i) => (
            <span key={m.key} title={m.detail} style={{ animationDelay: `${200 + i * 120}ms` }}
              className={`rounded-full bg-gradient-to-r px-2.5 py-0.5 text-[11px] font-black uppercase tracking-wider text-white motion-safe:animate-momentIn ${TONE[m.key] ?? "from-gray-500 to-gray-700"}`}>
              {m.title}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
