"use client";

import { useEffect } from "react";

let started = false;

function startRelay() {
  const section = document.querySelector<HTMLElement>(".relay")!;
  const stage = section.querySelector<HTMLElement>(".stage")!;
  const timed = [...section.querySelectorAll<HTMLElement>("[data-from]")];
  const stacked = [...section.querySelectorAll<HTMLElement>(".link, .panel, li")];
  // The same conditions as in the styles below.
  const pins = matchMedia("(min-width: 1081px) and (min-height: 700px)");
  const stacks = matchMedia("(max-width: 1080px)");
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const setProgress = (el: HTMLElement, progress: number) =>
    el.style.setProperty("--p", progress.toFixed(4));

  function draw() {
    if (stacks.matches) {
      // The work reaches a piece when it crosses a line three quarters of the way down the screen.
      const line = innerHeight * 0.74;
      const tops = stacked.map((el) => el.getBoundingClientRect().top);
      for (const [index, el] of stacked.entries()) {
        setProgress(el, clamp((line - tops[index]!) / (el.matches(".link") ? 46 : 70)));
      }
      return;
    }

    let scrolled = 1;
    if (pins.matches) {
      const padding = parseFloat(getComputedStyle(section).paddingTop);
      const { top, height } = section.getBoundingClientRect();
      const heldAt = parseFloat(getComputedStyle(stage).top);
      scrolled = clamp((heldAt - top - padding) / (height - padding - stage.offsetHeight));
    }
    for (const el of timed) {
      const from = Number(el.dataset.from);
      const progress = clamp((scrolled - from) / (Number(el.dataset.to) - from));
      setProgress(el, 1 - (1 - progress) ** 3);
    }
    section.style.setProperty("--scrolled", scrolled.toFixed(4));
  }

  
    let frame = 0;
    const queue = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        draw();
      });
    };
    addEventListener("scroll", queue, { passive: true });
    addEventListener("resize", queue);
    draw();
}

/** The page's scripts: menu border, scroll-driven relay, dropping icons and falling logos. */
export function Effects() {
  useEffect(() => {
    if (started) return;
    started = true;
    document.documentElement.classList.add("js");

    const nav = document.querySelector(".nav");
    const onScroll = () => nav?.classList.toggle("is-scrolled", window.scrollY > 12);
    addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    const observer = new IntersectionObserver(
      (entries) => {
        for (const { isIntersecting, target } of entries) {
          if (!isIntersecting) continue;
          target.classList.add("is-in");
          observer.unobserve(target);
        }
      },
      { rootMargin: "0px 0px -18% 0px" },
    );
    for (const thing of document.querySelectorAll(".s-praise .thing")) observer.observe(thing);

    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    startRelay();

    const loaded = new Promise<void>((resolve) => {
      if (document.readyState === "complete") resolve();
      else addEventListener("load", () => resolve(), { once: true });
    });
    void (async () => {
      const [{ startLogoPhysics }] = await Promise.all([import("@/lib/logoPhysics"), loaded, document.fonts.ready]);
      const entrance = document.querySelector(".hero")?.getAnimations({ subtree: true }) ?? [];
      await Promise.allSettled(entrance.map((animation) => animation.finished));
      startLogoPhysics();
    })();
  }, []);
  return null;
}
