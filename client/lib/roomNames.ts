// What to call a room on screen.
//
// A room's name is also its id, and for every room the server creates — a
// match, a bot match, a DM, a trending debate — that id is machine-made:
// "comp-q4k2xa-7f3b1", "arena-rex-a91c2-lx3k9", "dm-<userId>-<userId>". Those
// leaked into notifications, room headers, the room panel and the lobby as
// "#comp-q4k2xa-7f3b1". Only group rooms are named by a person, so only they
// keep "#name".

export type RoomKind = "dm" | "rapid" | "team" | "battle" | "tournament" | "training" | "trending" | "group";

// Battle Grounds rooms are "comp-<last 6 of the challenge's UUID>-…", which is
// hex, so it never starts with the "q" of Rapid or the "t" of team rooms.
export function roomKind(name: string | null | undefined): RoomKind {
  const n = name ?? "";
  if (n.startsWith("dm-") || n.startsWith("dm:")) return "dm";
  if (n.startsWith("comp-q")) return "rapid";
  if (n.startsWith("comp-t")) return "team";
  if (n.startsWith("comp-")) return "battle";
  if (n.startsWith("trn-")) return "tournament";
  if (n.startsWith("arena-")) return "training";
  if (n.startsWith("tr-")) return "trending";
  return "group";
}

// A trending room's name is its proposition, slugged: "tr-should-cities-ban-cars".
function unslug(slug: string): string {
  const words = slug.replace(/-+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Trending debate";
}

/**
 * A readable label for a room. `proposition` is preferred for a trending room
 * when the caller has it (the slug is lowercased and cut at 37 characters).
 */
export function roomLabel(name: string | null | undefined, opts: { proposition?: string | null } = {}): string {
  const n = name ?? "";
  switch (roomKind(n)) {
    case "dm": return "a direct message";
    case "rapid": return "a Rapid round";
    case "team": return "a team match";
    case "battle": return "a Battle Grounds match";
    case "tournament": return "a tournament match";
    case "training": return "a Training Grounds match";
    case "trending": return opts.proposition?.trim() || unslug(n.slice(3));
    default: return `#${n}`;
  }
}

/** The same, as a standalone title ("Rapid round" rather than "a Rapid round"). */
export function roomTitle(name: string | null | undefined, opts: { proposition?: string | null } = {}): string {
  const label = roomLabel(name, opts);
  return label.startsWith("a ") ? label[2].toUpperCase() + label.slice(3) : label;
}
