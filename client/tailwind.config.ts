import type { Config } from "tailwindcss";
import defaultTheme from "tailwindcss/defaultTheme";

const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      fontFamily: {
        // Wired to the next/font CSS variables set in app/layout.tsx. The fallback
        // chain keeps text legible if the webfont hasn't loaded yet.
        sans: ["var(--font-sans)", ...defaultTheme.fontFamily.sans],
        display: ["var(--font-display)", "var(--font-sans)", ...defaultTheme.fontFamily.sans],
      },
      colors: {
        // Logo palette — GROUNDS (green) / FOR (ink) / DEBATE (red)
        brand: {
          green: "#5FCF44",
          red: "#FA5252",
          ink: "#111827",
          // The logo greens/reds are tuned for a dark background and are too light to
          // read as TEXT on white: #5FCF44 measures 2.0:1 and #FA5252 3.3:1, against a
          // 4.5:1 minimum. These are the same hues darkened for light-mode text —
          // 5.6:1 and 5.9:1. The logo itself still uses the originals.
          "green-ink": "#35762A",
          "red-ink": "#C42121",
        },
      },
      // One elevation scale so cards/heroes/CTAs stop inventing their own shadows.
      // Tuned soft for light mode; dark mode leans on borders (shadows read faintly
      // on near-black), so these are additive, never a contrast dependency.
      boxShadow: {
        card: "0 1px 2px rgba(16,24,40,0.04), 0 1px 3px rgba(16,24,40,0.06)",
        elevated: "0 4px 14px -3px rgba(16,24,40,0.10), 0 2px 6px -2px rgba(16,24,40,0.06)",
        hero: "0 24px 48px -16px rgba(16,24,40,0.20), 0 8px 20px -8px rgba(16,24,40,0.10)",
        // Rapid's signature — an orange lift for the front-door CTA.
        glow: "0 10px 30px -8px rgba(234,88,12,0.45)",
      },
      keyframes: {
        fadeIn: {
          from: { opacity: "0", transform: "translateY(4px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        // Section/list entrances (pair with staggered animation-delay).
        fadeInUp: {
          from: { opacity: "0", transform: "translateY(12px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        // Reveal pop for the VS card / result moments.
        popIn: {
          "0%": { opacity: "0", transform: "scale(0.94)" },
          "60%": { opacity: "1", transform: "scale(1.02)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
        // Matchmaking: concentric rings scanning outward.
        radar: {
          "0%": { transform: "scale(0.5)", opacity: "0.55" },
          "100%": { transform: "scale(2.4)", opacity: "0" },
        },
        // Ambient "live"/energy pulse for dots and the searching state.
        pulseGlow: {
          "0%, 100%": { opacity: "1", transform: "scale(1)" },
          "50%": { opacity: "0.55", transform: "scale(0.88)" },
        },
        // A quick white pulse over the proposition bar when it shifts — rides on a
        // decorative overlay so the segments keep their own width transition.
        barFlash: {
          "0%": { opacity: "0" },
          "40%": { opacity: "0.35" },
          "100%": { opacity: "0" },
        },
        // Skeleton shimmer for loading surfaces.
        shimmer: {
          "100%": { transform: "translateX(100%)" },
        },
        // Rapid: a verdict stamp slamming onto a reply, then fading.
        stampIn: {
          "0%": { opacity: "0", transform: "translate(-50%, -50%) rotate(-14deg) scale(2.4)" },
          "18%": { opacity: "1", transform: "translate(-50%, -50%) rotate(-10deg) scale(0.92)" },
          "28%": { transform: "translate(-50%, -50%) rotate(-10deg) scale(1.04)" },
          "36%": { transform: "translate(-50%, -50%) rotate(-10deg) scale(1)" },
          "80%": { opacity: "1" },
          "100%": { opacity: "0", transform: "translate(-50%, -50%) rotate(-10deg) scale(1)" },
        },
        // The reply a REFUTED stamp lands on takes the hit.
        shake: {
          "0%, 100%": { transform: "translateX(0)" },
          "15%": { transform: "translateX(-5px)" },
          "30%": { transform: "translateX(4px)" },
          "45%": { transform: "translateX(-3px)" },
          "60%": { transform: "translateX(2px)" },
          "75%": { transform: "translateX(-1px)" },
        },
        // A swing's "+14" lifting off the reply / bar that caused it.
        swingFloat: {
          "0%": { opacity: "0", transform: "translateY(6px) scale(0.7)" },
          "15%": { opacity: "1", transform: "translateY(0) scale(1.15)" },
          "30%": { transform: "translateY(0) scale(1)" },
          "75%": { opacity: "1", transform: "translateY(-6px)" },
          "100%": { opacity: "0", transform: "translateY(-14px)" },
        },
        // A big swing: the bar flares.
        swingFlare: {
          "0%": { boxShadow: "0 0 0 0 rgba(251,146,60,0)" },
          "30%": { boxShadow: "0 0 0 4px rgba(251,146,60,0.55)" },
          "100%": { boxShadow: "0 0 0 10px rgba(251,146,60,0)" },
        },
        // A named moment's title card arriving on the result.
        momentIn: {
          "0%": { opacity: "0", transform: "translateY(-8px) scale(1.25)", letterSpacing: "0.3em" },
          "60%": { opacity: "1", transform: "translateY(0) scale(0.98)" },
          "100%": { opacity: "1", transform: "translateY(0) scale(1)" },
        },
      },
      animation: {
        fadeIn: "fadeIn 200ms ease-out",
        fadeInUp: "fadeInUp 500ms cubic-bezier(0.16,1,0.3,1) both",
        popIn: "popIn 380ms cubic-bezier(0.16,1,0.3,1) both",
        radar: "radar 2.2s ease-out infinite",
        pulseGlow: "pulseGlow 1.6s ease-in-out infinite",
        barFlash: "barFlash 600ms ease-out",
        shimmer: "shimmer 1.4s infinite",
        stampIn: "stampIn 1600ms cubic-bezier(0.2,0.9,0.3,1.2) both",
        shake: "shake 420ms ease-out 180ms",
        swingFloat: "swingFloat 1800ms ease-out both",
        swingFlare: "swingFlare 900ms ease-out",
        momentIn: "momentIn 520ms cubic-bezier(0.16,1,0.3,1) both",
      },
    },
  },
  plugins: [],
};

export default config;
