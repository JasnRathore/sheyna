import Image, { type StaticImageData } from "next/image";
import logo from "@/assets/sheyna.png";
import answerShot from "@/assets/app/answer.png";
import modesShot from "@/assets/app/modes.png";
import newShot from "@/assets/app/new.png";
import reviewShot from "@/assets/app/review.png";
import settingsShot from "@/assets/app/settings.png";
import voiceShot from "@/assets/app/voice.png";
import { Checkmark, CircleRing, CoralKey, CraftScissors, CrtMonitor, CurlyArrow, FloppyDisk, LightningBolt, LoopArrowOrange, MapPin, OpenBook, PaperPlane, PencilSharpener, Rocket, SchoolBackpack, SparkleFour, SpiralNotebook, TinyPaperclip, Trophy, WoodenRuler, YellowPencil } from "trazo-stickers";
import { Intro } from "@/components/intro/intro";
import { Effects } from "@/components/effects";
import { Buttons, FloatingLogos } from "@/components/page-parts";
import { icon, PROVIDERS } from "@/lib/providers";
import { DOCS_URL, RELEASES_URL, REPO_URL } from "@/lib/site";

const screens = [
  ["Speak your language.", "voice", voiceShot, "Language menu with Auto, Hindi, Marathi and English"],
  ["You decide what runs.", "approval", modesShot, "Permission modes: edit files, ask first, plan only"],
  ["Start from a suggestion.", "start", newShot, "New session screen with suggested tasks"],
  ["Sessions keep running.", "sessions", settingsShot, "Settings with background sessions"],
] as const;

const screenIcons = { voice: LightningBolt, approval: CoralKey, start: LoopArrowOrange, sessions: FloppyDisk };

function Shot({ src, alt, sizes }: { src: StaticImageData; alt: string; sizes: string }) {
  return <div className="win"><Image src={src} alt={alt} sizes={sizes} quality={75} style={{ display: "block", width: "100%", height: "auto" }} /></div>;
}

const noteIcons = {
  "Lean context": CraftScissors,
  "Permissions": CoralKey,
  "Voice input": Checkmark,
  "Attachments": TinyPaperclip,
  "No direct file or network access": CircleRing,
  "History": LoopArrowOrange,
  "Spoken replies": Rocket,
  "tools.agent.run": SparkleFour,
  "git diff | sheyna": CurlyArrow,
  "Sessions": FloppyDisk,
  "Rules": WoodenRuler,
  "Extend it": LightningBolt,
  "Compaction": SpiralNotebook,
  "Safety": SchoolBackpack,
  "Providers": MapPin,
  "Desktop": CrtMonitor,
};

const wall = [
  [["m", "Only what a script passes to text() returns to the model.", "Lean context"], ["l", "Four modes: plan, ask, edit, auto.", "Permissions"], ["s", "Hold the mic and speak in Hindi, Marathi or English, then edit the transcript.", "Voice input"], ["m", "Attach text files and images.", "Attachments"]],
  [["l", "Scripts run in a sandbox.", "No direct file or network access"], ["m", "Rewind the conversation, and restore files too.", "History"], ["s", "Turn on Read replies aloud to hear completed assistant replies.", "Spoken replies"], ["m", "Delegate to a sub-agent with its own context.", "tools.agent.run"]],
  [["m", "Pipe a diff straight in.", "git diff | sheyna"], ["l", "Your history stays on your machine.", "Sessions"], ["m", "Allow, ask and deny rules.", "Rules"], ["s", "Skills and custom commands.", "Extend it"]],
  [["m", "Summarise long chats automatically.", "Compaction"], ["m", "Shell children do not inherit provider API keys.", "Safety"], ["s", "Several API keys per provider.", "Providers"], ["m", "A desktop app with a changes review panel.", "Desktop"]],
] as const;

function Prompt() {
  return (
    <div className="prompt-box s-prompt">
      <p className="s-prompt">
        Add input validation to <span className="chip s-prompt">src/parse.ts</span> and <span className="chip s-prompt">run the tests</span>
      </p>
      <div className="bar s-prompt" aria-hidden="true">
        <span className="model s-prompt">sarvam-105b</span>
        <span className="send s-prompt"><PaperPlane size={24} color="#fff" /></span>
      </div>
    </div>
  );
}

const step = (row: number, col: number, from: number, who: string, text: string) => (
  <li className="s-relay" data-from={from} data-to={from + 0.09} style={{ gridRow: row, gridColumn: `${col + 1} / span 2` }}>
    <div className="s-relay"><b className="s-relay">{who}</b><p className="s-relay">{text}</p></div>
  </li>
);

function Stop({ name, done, children }: { name: string; done?: boolean; children: React.ReactNode }) {
  return (
    <>
      <i className="link s-relay" aria-hidden="true" />
      <div className={`stop panel s-relay${done ? " done" : ""}`}>
        <div className="name s-relay">{name}</div>
        <ol className="s-relay">{children}</ol>
      </div>
    </>
  );
}

export default function Home() {
  return (
    <div className="page home">
      <Intro />
      <Effects />
      <nav className="nav">
        <div className="nav-inner">
          <a href="#" className="nav-brand" style={{ alignItems: "center", gap: 8 }}>
            <Image src={logo} alt="" width={22} height={22} />
            <span className="nav-brand-name">sheyna</span>
          </a>
          <div className="nav-right">
            <a className="nav-link" href={DOCS_URL}>Docs</a>
            <a className="nav-link" href={REPO_URL} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <img src="/logos/github.svg" alt="" width="15" height="15" />GitHub
            </a>
            <a className="nav-link" href={RELEASES_URL}>Download</a>
          </div>
        </div>
      </nav>

      <main className="main">
        <section className="hero s-hero">
          <FloatingLogos />
          <div className="hero-copy s-hero">
            <h1 className="s-hero" data-rise="">
              {["Code in the", "language you", "think in."].map((l) => <span key={l} className="s-hero">{l} </span>)}
            </h1>
            <p className="s-hero" data-rise="" style={{ "--d": "90ms" } as React.CSSProperties}>
              Ask in Hindi, Marathi, English or Hinglish. sheyna is a coding agent for your desktop and terminal that runs on <strong>your own model</strong>.{" "}
              <span className="hero-say s-hero">You can speak to it in Hindi or Marathi.</span>
            </p>
            <div className="actions s-hero">
              <div className="s-hero" data-rise="" style={{ "--d": "180ms" } as React.CSSProperties}><Buttons source /></div>
              <div className="award s-hero" data-rise="" style={{ "--d": "240ms" } as React.CSSProperties}>
                <strong className="s-hero">New: voice input and spoken replies</strong>
                <span className="install">npm install &amp;&amp; npm run build</span>
              </div>
            </div>
          </div>
          <div className="hero-stage s-hero" role="group" aria-label="Screenshots of the sheyna desktop app">
            <div className="hero-desktop tilt s-hero">
              <Shot src={answerShot} alt="sheyna answering a question asked in Hindi" sizes="(max-width: 900px) 135vw, 800px" />
            </div>
            <div className="hero-second tilt s-hero">
              <Shot src={reviewShot} alt="Changes panel showing a diff" sizes="(max-width: 900px) 80vw, 500px" />
            </div>
          </div>
        </section>

        <section className="byo s-byo">
          <h2 className="s-byo">{["Bring your", "own model."].map((l) => <span key={l} className="s-byo">{l} </span>)}</h2>
          <ul className="s-byo">
            {PROVIDERS.map((p) => (
              <li key={p.id} className="s-byo">
                <span className="tile tilt s-byo"><img className="s-byo" src={icon(p.id)} alt="" width="48" height="48" /></span>
                <strong className="s-byo">{p.name}</strong>
                <code className="s-byo">{p.setup}</code>
              </li>
            ))}
          </ul>
        </section>

        {/* Must directly follow .byo: the falling logos look for this heading. */}
        <section className="relay s-relay">
          <div className="stage s-relay" data-holds="">
            <h2 className="s-relay">{["From one prompt", "to a checked change"].map((l) => <span key={l} className="s-relay">{l} </span>)}</h2>
            <div className="lanes s-relay">
              {["You", "sheyna", "Sub-agent"].map((m, i) => (
                <div key={m} className="lane s-relay" style={{ gridRow: i + 1 }} aria-hidden="true"><span className="s-relay">{m}</span></div>
              ))}
              <div className="wires s-relay" aria-hidden="true">
                {[["a", 0.25, 0.31], ["b", 0.38, 0.44], ["c", 0.5, 0.56], ["d", 0.62, 0.68], ["e", 0.74, 0.86]].map(([id, from, to]) => (
                  <i key={id} className={`${id} s-relay`} data-from={from} data-to={to} />
                ))}
              </div>
              <div className="stop s-relay">
                <div className="name s-relay">You</div>
                <div className="box s-relay" data-from="0" data-to="0.22"><Prompt /></div>
              </div>
              <Stop name="sheyna">
                {step(2, 2, 0.3, "Read", "Searches the code")}
                {step(2, 4, 0.42, "Edit", "Changes the file")}
                {step(2, 6, 0.54, "Test", "Asks, then runs them")}
              </Stop>
              <Stop name="Sub-agent">{step(3, 7, 0.66, "Review", "Checks the change")}</Stop>
              <Stop name="You" done>{step(1, 8, 0.84, "Done", "Changed and verified.")}</Stop>
            </div>
          </div>
        </section>

        <section className="phones s-phones">
          <div className="phones-head s-phones">
            <h2 className="s-phones" id="phones-title">{["Small surface,", "plenty of control"].map((l) => <span key={l} className="s-phones">{l} </span>)}</h2>
          </div>
          <div className="phones-row s-phones" role="region" aria-labelledby="phones-title" tabIndex={0}>
            {screens.map(([caption, title, shot, alt]) => {
              const Icon = screenIcons[title];
              return (
              <figure key={title} className="tilt s-phones">
                <figcaption className="s-phones"><Icon size={34} className="caption-icon" />{caption}</figcaption>
                <Shot src={shot} alt={alt} sizes="(max-width: 900px) 100vw, 520px" />
              </figure>
              );
            })}
          </div>
        </section>

        <section className="praise s-praise">
          <blockquote className="s-praise">
            A <b className="s-praise">small, typed, provider-agnostic</b> agent that works with <b className="s-praise">any compatible{" "}
              <span className="keep s-praise">model
                <span className="thing agents s-praise" aria-hidden="true">
                  {PROVIDERS.map((p) => <i key={p.id} className="s-praise"><img className="s-praise" src={icon(p.id)} alt="" /></i>)}
                </span>
              </span>
            </b>, writes <b className="s-praise">short programs instead of long tool chains</b>, and keeps <b className="s-praise">your history on your{" "}
              <span className="keep s-praise">machine
                <span className="thing icon s-praise" aria-hidden="true"><i className="s-praise"><Image className="s-praise" src={logo} alt="" width={160} height={160} /></i></span>
              </span>
            </b>.
          </blockquote>
        </section>

        <section className="wall s-wall">
          <h2 className="s-wall">Everything around the one tool</h2>
          <div className="wall-columns s-wall">
            {wall.map((column, i) => (
              <div key={i} className="s-wall">
                {column.map(([size, text, label]) => {
                  const Icon = noteIcons[label];
                  return (
                  <div key={label} className="tilt s-wall" data-size={size}>
                    <Icon size={size === "l" ? 56 : 34} className="note-icon" />
                    <p className="note">{text}<span>{label}</span></p>
                  </div>
                  );
                })}
              </div>
            ))}
          </div>
        </section>

        <section className="fork s-fork">
          <div className="loud tilt s-fork"><p className="note">&ldquo;Instead of handing the model a dozen native tools, it gets one native tool.&rdquo;<span>from the sheyna README</span></p></div>
          <div className="copy s-fork">
            <h2 className="s-fork">If you don&rsquo;t like something, change it.</h2>
            <p className="lead s-fork">TypeScript all the way through.</p>
            <div className="stack">
              <img src="/logos/typescript.svg" alt="TypeScript" width="26" height="26" />
              <img src="/logos/nodejs.svg" alt="Node.js" width="26" height="26" />
            </div>
            <p className="s-fork"><strong>Read the loop.</strong> See how scripts run. <strong>Add a tool.</strong> Extend the host bridge. <strong>Build your own.</strong> Node.js 20 or newer is enough.</p>
            <a className="source s-fork" href={REPO_URL}><img src="/logos/github.svg" alt="" width="18" height="18" />Browse the code</a>
          </div>
        </section>

        <section className="cta s-cta">
          <h2 className="s-cta">{["Your language.", "Your model."].map((l) => <span key={l} className="s-cta">{l} </span>)}</h2>
          <Buttons />
          <div className="pile s-cta" aria-hidden="true">
            {PROVIDERS.map((p) => (
              <span key={p.id} className="s-cta" data-harness={p.id}><img className="s-cta" src={icon(p.id)} alt="" /></span>
            ))}
          </div>
        </section>
      </main>

      <footer className="footer">
        <div className="footer-inner">
          <div className="footer-brand"><Image src={logo} alt="" width={20} height={20} /><span>sheyna</span></div>
          <div className="footer-links">
            <a href={REPO_URL}>GitHub</a>
            <a href={DOCS_URL}>Docs</a>
            <a href={RELEASES_URL}>Releases</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
