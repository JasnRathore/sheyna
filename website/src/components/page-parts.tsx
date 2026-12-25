import { BookStack, DownArrow } from "trazo-stickers";
import { icon, PROVIDERS } from "@/lib/providers";
import { DOCS_URL, RELEASES_URL, REPO_URL } from "@/lib/site";

export function Buttons({ source }: { source?: boolean }) {
  return (
    <div className="dl s-dl">
      <a className="dl-btn dl-btn--main s-dl" href={RELEASES_URL}><DownArrow size={18} color="#fff" />Download sheyna</a>
      <a className="dl-btn s-dl" href={DOCS_URL}><BookStack size={18} />Read the docs</a>
      {source && <a className="dl-btn dl-btn--source s-dl" href={REPO_URL}><img src="/logos/github.svg" alt="" width="17" height="17" />View the code</a>}
    </div>
  );
}

export function FloatingLogos() {
  return (
    <div className="hero-float s-float" aria-hidden="true">
      {PROVIDERS.map((p) => (
        <span key={p.id} className="hero-float-mark s-float" data-harness={p.id}>
          <span className="hero-float-card s-float"><img className="s-float" src={icon(p.id)} alt="" /></span>
        </span>
      ))}
    </div>
  );
}
