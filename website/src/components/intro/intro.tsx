"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import logo from "@/assets/sheyna.png";
import { Stage } from "@/stageshow/stage";
import { Prompt, Caret } from "@/stageshow/window";
import { ArrowUp, Check, ChevronDown, ChevronRight, ChevronsUpDown, Copy, FileDiff, FolderPlus, GraduationCap, KeyRound, Mic, LoaderCircle, Minus, PanelLeft, Paperclip, RefreshCw, Search, Settings, X } from "lucide-react";
import { Avatar, Style } from "@dicebear/core";
import gaze from "@dicebear/styles/gaze-3d.json";
import glass from "@dicebear/styles/glass.json";
import { Camera } from "@/stageshow/motion/Camera";
import type { Rect } from "@/stageshow/measure";
import type { Script } from "@/stageshow/act";
import "./intro.css";

type S = {
  step: string; awake: boolean; caption: string; draft: string; asked: number; busy: boolean; ask: boolean; done: number; review: boolean;
  term: boolean; cmd: string; out: number; web: boolean; full: boolean; url: string; loaded: boolean; focus: Rect | null;
};

const initial: S = { step: "boot", awake: false, caption: "", draft: "", asked: 0, busy: false, ask: false, done: 0, review: false, term: false, cmd: "", out: 0, web: false, full: false, url: "", loaded: false, focus: null };
// Module constants: the stage restarts its script if these change identity between renders.
const CURSOR = { at: "rest", style: "real" as const, idle: 500 };
const POSTER: S = { ...initial, step: "end", awake: true, web: true, full: true, loaded: true };
const TASK = "Build a website for sheyna";
const OUT = ["[main 4f2a9c1] Add the sheyna website", " 1 file changed", "✓ Ready to ship"];
// The same avatar libraries the desktop app uses for projects and sessions.
const PROJECT = new Avatar(new Style(gaze), { seed: "sheyna" }).toDataUri();
const SESSION = new Avatar(new Style(glass), { seed: "build-the-website", borderRadius: 30 }).toDataUri();

// The canvas takes the viewport's shape, so the desktop fills the screen and the
// final browser window lines up pixel for pixel with the real page behind it.
type View = { w: number; h: number; page: number; tall: number };
function measure(): View {
  const vw = window.innerWidth, vh = window.innerHeight;
  const h = vw < vh ? Math.round((390 * vh) / vw) : Math.max(720, Math.round(vh / 2));
  return { w: Math.round((h * vw) / vh), h, page: vw, tall: vh };
}

/* A copy of the desktop app's look (colors, layout and labels from desktop/src). The session
   shown is illustrative. Everything on screen changes because of the cursor or the keyboard. */
function Scene({ s, view }: { s: S; view: View }) {
  const scale = view.w / view.page;
  return (
    <div className={"mac" + (s.awake ? " awake" : "") + (view.w < view.h ? " tall" : "")}>
      <div className="app">
        <aside className="rail">
          <span><Search size={16} /></span><span><Settings size={16} /></span><span><FolderPlus size={16} /></span>
          <hr />
          <span><img src={PROJECT} alt="" /></span>
          <span className="current"><img src={SESSION} alt="" /><b className={s.busy ? "busy" : undefined} /></span>
          <span className="end"><KeyRound size={16} /></span>
        </aside>

        <main className="x-panel">
          <header><PanelLeft size={15} /><p>{s.asked ? TASK : "New session"}</p>{s.asked > 0 && <span className={s.review ? "review-btn on" : "review-btn"} data-target="review" data-cursor="pointer"><FileDiff size={14} />Review</span>}</header>
          <div className="thread">
            {!s.asked && (
              <div className="hello">
                <b>What should we work on?</b>
                <code>~/sheyna</code>
                <span>Explain how this project works</span><span>Review my uncommitted changes</span><span>Run the tests and fix failures</span>
              </div>
            )}
            {s.asked > 0 && (
              <>
                <div className="bubble">{TASK}</div>
                <div className="run">{s.done > 0 ? <Check size={14} className="ok" /> : <LoaderCircle size={14} className="spin" />}<span>{s.done > 0 ? "Read README.md, changed 1 file, ran 1 command" : "Working"}</span><ChevronRight size={14} /></div>
              </>
            )}
            {s.done > 0 && <><p className="reply">Your landing page is in <code>website/</code>. The build passes.</p><small>sarvam-105b · 3 requests · 14s</small></>}
          </div>
          <div className="dock-area">
            {s.ask && (
              <div className="prompt" data-target="prompt">
                <p>Run this command?</p>
                <pre>npm run build</pre>
                <div className="choices"><span>Deny</span><span>Always allow</span><span>Allow all this session</span><span className="primary" data-target="allow" data-cursor="pointer">Allow once</span></div>
              </div>
            )}
            <div className="composer" data-target="composer">
              <div className={s.draft ? "field" : "field empty"}>{s.draft || "Describe a task, or type / for commands, @ for files"}<Caret /></div>
              <div className="tools">
                <Paperclip size={15} />
                <span>Edit files<ChevronDown size={13} /></span>
                <span>sarvam-105b<ChevronsUpDown size={13} /></span>
                <span className="x-extra">High<ChevronDown size={13} /></span>
                <span className="x-extra"><GraduationCap size={14} />Learn</span>
                <span className="x-extra">Auto<ChevronDown size={13} /></span>
                <span className="x-mic"><Mic size={15} /></span>
                <span className="x-send" data-target="send" data-cursor="pointer"><ArrowUp size={16} /></span>
              </div>
            </div>
          </div>
        </main>

        <section className={s.review ? "review on" : "review"}>
          <header><p>Changes</p><RefreshCw size={14} /><span data-target="close" data-cursor="pointer"><X size={15} /></span></header>
          <div className="changes">
            <div className="fold"><ChevronDown size={13} />website/src/app/page.tsx<em>+7</em></div>
            <pre data-target="diff">
              <span>{"export default function Home() {"}</span>
              <span>{"  return ("}</span>
              <span className="add">{'+   <main className="hero">'}</span>
              <span className="add">{"+     <h1>"}</span>
              <span className="add">{"+       Code in the language you think in."}</span>
              <span className="add">{"+     </h1>"}</span>
              <span className="add">{"+     <Providers />"}</span>
              <span className="add">{"+     <Download />"}</span>
              <span className="add">{"+   </main>"}</span>
              <span>{"  );"}</span>
              <span>{"}"}</span>
            </pre>
          </div>
        </section>

        <div className="notch">
          <span className="nc top" /><span className="nc inner" /><span className="floor" /><span className="edge" /><span className="nc end" />
          <div className="tile"><span><Minus size={14} /></span><span><Copy size={12} style={{ scale: "-1 1" }} /></span><span><X size={14} /></span></div>
        </div>
      </div>

      <div className={s.term ? "tui on" : "tui"}>
        <div className="tui-win">
          <div className="tui-bar"><div className="lights"><i /><i /><i /></div>sheyna — Terminal</div>
          <div className="tui-body">
            <Prompt path="~/sheyna">{s.cmd}{s.out === 0 && <Caret />}</Prompt>
            {OUT.slice(0, s.out).map((line) => <div key={line} className={line.startsWith("✓") ? "tui-line ok" : "tui-line"}>{line}</div>)}
            {s.out === OUT.length && <Prompt path="~/sheyna"><Caret /></Prompt>}
          </div>
        </div>
      </div>

      <div className={"mac-app web" + (s.web ? " on" : "") + (s.full ? " full" : "")}>
        <div className="in-browser">
          <div className="in-toolbar"><i /><i /><i /><div className="in-url">{s.url || "Search or enter address"}</div></div>
          <div className="in-page">
            <iframe src="/" title="" tabIndex={-1} className={s.loaded ? "on" : undefined} style={{ width: view.page, height: view.tall, transform: `scale(${scale})` }} />
          </div>
        </div>
      </div>
    </div>
  );
}

function createScript(host: string, tall: boolean, done: () => void): Script<S> {
  return async (a) => {
    const zoom = async (name: string, hold: number) => { await a.set({ focus: a.rect(name, { layout: true }) }); await a.wait(hold); };
    const wide = async (hold: number) => { await a.set({ focus: null }); await a.wait(hold); };
    const send = async () => {
      await a.type("draft", TASK, { interval: 40 });
      await a.wait(350);
      await a.click("send");
      await a.set({ draft: "", asked: 1, busy: true });
    };

    await a.wait(1200);
    await a.set({ awake: true, step: "open" });
    await a.wait(900);

    await a.set({ caption: "Ask for a website", step: "compose" });
    await zoom("composer", 800);
    await send();
    await wide(1100);

    await a.set({ ask: true, caption: "Commands wait for your yes", step: "approve" });
    await zoom("prompt", 900);
    await a.click("allow");
    await a.set({ ask: false });
    await wide(600);
    await a.set({ done: 1, busy: false });
    await a.wait(800);

    await a.set({ caption: "Review every change", step: "review" });
    await a.click("review");
    await a.set({ review: true });
    await a.wait(700);
    await zoom("diff", 1500);
    await wide(600);
    if (tall) { await a.click("close"); await a.set({ review: false }); await a.wait(400); }

    await a.set({ caption: "Commit it from your terminal", step: "terminal" });
    await a.key("alt+tab");
    await a.set({ term: true });
    await a.wait(600);
    await a.type("cmd", 'git commit -am "Add the sheyna website"', { interval: 55 });
    await a.key("enter");
    for (let out = 1; out <= OUT.length; out++) {
      await a.set({ out });
      await a.wait(250);
    }
    await a.wait(600);

    await a.set({ caption: "", step: "browser" });
    await a.set({ web: true });
    await a.wait(700);
    await a.type("url", host, { interval: 40 });
    await a.key("enter");
    await a.set({ loaded: true, step: "loaded" });
    await a.wait(900);
    await a.set({ full: true, step: "end" });
    await a.wait(1300);
    done();
  };
}

export function Intro() {
  const [phase, setPhase] = useState<"idle" | "play" | "leave" | "gone">("idle");
  const timer = useRef(0);
  const [ended, setEnded] = useState(false);
  const [view, setView] = useState<View | null>(null);

  const finish = useCallback(() => {
    setPhase((p) => (p === "gone" ? p : "leave"));
    document.documentElement.classList.remove("intro-playing");
    try { sessionStorage.setItem("sheyna-intro", "1"); } catch {}
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setPhase("gone"), 700);
  }, []);
  const script = useCallback<Script<S>>((a) => createScript(window.location.host, window.innerWidth < window.innerHeight, () => {
    // The last frame is the page itself: skip its entrance and hold the frame while fading.
    document.documentElement.classList.add("intro-landed");
    setEnded(true);
    finish();
  })(a), [finish]);

  useEffect(() => {
    // The inline script in the layout decides whether this visit gets the intro.
    if (!document.documentElement.classList.contains("intro-playing")) return;
    const frame = requestAnimationFrame(() => {
      setView(measure());
      setPhase("play");
    });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && finish();
    addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener("keydown", onKey);
    };
  }, [finish]);

  if (phase === "gone") return null;

  return (
    <div className="intro" data-phase={phase} data-landed={ended || undefined}>
      {phase !== "idle" && view && (
        <div className="in-frame" aria-hidden="true">
          <Stage<S>
            width={view.w}
            height={view.h}
            fill
            theme="dark"
            play="once"
            initial={initial}
            poster={POSTER}
            script={script}
            cursor={CURSOR}
          >
            {(state) => {
              const s = ended ? POSTER : state;
              return (
                <>
                  <span className="in-rest" data-target="rest" />
                  <div className="in-scene" data-step={s.step}>
                    <Camera focus={s.focus} max={1.9} pad={48} duration={550} feather={0}><Scene s={s} view={view} /></Camera>
                    {s.caption && <div key={s.caption} className="in-caption">{s.caption}</div>}
                    <div className={s.awake ? "mac-boot away" : "mac-boot"}><Image src={logo} alt="" width={104} height={104} priority /><i /></div>
                  </div>
                </>
              );
            }}
          </Stage>
        </div>
      )}
      <button type="button" className="in-skip" onClick={finish}>Skip intro</button>
    </div>
  );
}
