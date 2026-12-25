import type { Metadata } from "next";
import { Yatra_One } from "next/font/google";
import "@fontsource-variable/inter";
import "./globals.css";
import "./t3.css";
import "./sheyna.css";

// Self-hosted at build time by next/font; the header reads it through --font-yatra.
const yatra = Yatra_One({ subsets: ["latin", "devanagari"], weight: "400", display: "swap", variable: "--font-yatra" });

export const metadata: Metadata = {
  title: "sheyna | A coding agent with one tool",
  description: "A coding agent for Sarvam AI and any OpenAI-compatible API. CLI, full-screen terminal UI and desktop app.",
};

// ?intro is an explicit request to watch, so it plays even when the system asks for reduced motion.
const INTRO = `try{var d=document.documentElement;if(window!==top){d.classList.add("intro-landed")}else{var asked=/[?&]intro(=|&|$)/.test(location.search);if(asked||(!matchMedia("(prefers-reduced-motion: reduce)").matches&&!sessionStorage.getItem("sheyna-intro")&&scrollY<10&&!location.hash)){d.classList.add("intro-playing");if(asked)d.classList.add("force-motion");setTimeout(function(){d.classList.remove("intro-playing")},60000)}}}catch(e){}`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`dark ${yatra.variable}`} suppressHydrationWarning>
      <body>
        {/* Runs before first paint, so the page never flashes ahead of the intro. Add ?intro to replay, even with reduced motion on. */}
        <script dangerouslySetInnerHTML={{ __html: INTRO }} />
        {children}
      </body>
    </html>
  );
}
