import { Check, CircleAlert, GraduationCap, LoaderCircle, Pencil, RotateCcw, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { Item } from "@/state";

export type VoiceRequest = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;

const LANGUAGE_NAME: Record<string, string> = { "hi-IN": "हिन्दी", "mr-IN": "मराठी", "en-IN": "English", hinglish: "Hinglish" };
const langLabel = (lang: string) => LANGUAGE_NAME[lang] ?? lang;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const lines = (text: string) => text.replace(/\r/g, "").split("\n");

/** Confirmation card shown before any file changes: the plan in the student's language. */
export function VoicePlanCard({
  item,
  request,
  onClose,
  onCorrect,
}: {
  item: Extract<Item, { kind: "voicePlan" }>;
  request: VoiceRequest;
  onClose: (planId: string) => void;
  onCorrect: (text: string) => void;
}) {
  const [busy, setBusy] = useState<"yes" | "correct" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Hinglish uses the Hindi button labels (Yes/Correct/Cancel).
  const labelLang = item.lang === "hinglish" ? "hi-IN" : item.lang;
  const decide = async (choice: "yes" | "correct" | "cancel") => {
    setBusy(choice);
    setError(null);
    try {
      const result = await request<{ text?: string }>("voiceApprove", { id: item.planId, choice });
      onClose(item.planId);
      if (choice === "correct") onCorrect(result.text ?? item.text);
    } catch (err) {
      setError(errorText(err));
      setBusy(null);
    }
  };
  return (
    <div className="bg-card rounded-xl border p-3 shadow-sm">
      <div className="text-muted-foreground mb-1 flex items-center gap-2 text-xs">
        <Pencil className="size-3.5" />
        Plan · {langLabel(item.lang)}
      </div>
      <p className="mb-2 text-sm font-medium whitespace-pre-wrap">{item.summary}</p>
      {item.files.length > 0 && (
        <ul className="mb-3 flex flex-wrap gap-1.5">
          {item.files.map((file) => (
            <li key={file} className="bg-deep rounded-md border px-2 py-0.5 font-mono text-xs">{file}</li>
          ))}
        </ul>
      )}
      <p className="text-muted-foreground mb-3 text-xs">No files change until you say yes.</p>
      {error && <p className="text-destructive mb-2 text-xs">{error}</p>}
      <div className="flex flex-wrap justify-end gap-1.5">
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void decide("cancel")}>
          <X />{labelLang === "mr-IN" ? "रद्द करा" : labelLang === "hi-IN" ? "रद्द करें" : "Cancel"}
        </Button>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void decide("correct")}>
          <Pencil />{busy === "correct" ? "…" : labelLang === "mr-IN" ? "बदला" : labelLang === "hi-IN" ? "बदलें" : "Correct"}
        </Button>
        <Button size="sm" disabled={busy !== null} onClick={() => void decide("yes")}>
          {busy === "yes" ? <LoaderCircle className="animate-spin" /> : <Check />}
          {labelLang === "mr-IN" ? "होय" : labelLang === "hi-IN" ? "हाँ" : "Yes"}
        </Button>
      </div>
    </div>
  );
}

/** Result card after an accepted change: explanation, diff, spoken summary, teach mode and undo. */
export function VoiceResultCard({ item, request }: { item: Extract<Item, { kind: "voiceResult" }>; request: VoiceRequest }) {
  const [playing, setPlaying] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoMessage, setUndoMessage] = useState<string | null>(null);
  const [level, setLevel] = useState<"beginner" | "intermediate">("beginner");
  const [question, setQuestion] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState("");
  const [hint, setHint] = useState<string | null>(null);
  const [teachExplanation, setTeachExplanation] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const [sending, setSending] = useState(false);
  const [teachError, setTeachError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const speak = async (text: string) => {
    setSpeechError(null);
    setPlaying(true);
    try {
      const res = await request<{ audio: string; mime: string }>("voiceSpeak", { text, lang: item.lang });
      const audio = new Audio(`data:${res.mime};base64,${res.audio}`);
      audioRef.current = audio;
      audio.onended = () => setPlaying(false);
      audio.onerror = () => {
        setPlaying(false);
        setSpeechError("Audio playback failed; read the summary above.");
      };
      await audio.play();
    } catch (err) {
      setPlaying(false);
      setSpeechError(errorText(err));
    }
  };

  // Read the short summary aloud once when the card appears; on failure the text stays.
  useEffect(() => {
    if (item.spoken) void speak(item.spoken);
    return () => {
      audioRef.current?.pause();
      audioRef.current = null;
    };
  }, [item.resultId]);

  const undo = async () => {
    setUndoing(true);
    setUndoMessage(null);
    try {
      const res = await request<{ message?: string; ok?: boolean }>("voiceUndo", { id: item.resultId });
      setUndoMessage(res.message ?? (res.ok === false ? "Nothing to undo." : "Change undone."));
    } catch (err) {
      setUndoMessage(errorText(err));
    } finally {
      setUndoing(false);
    }
  };

  const askQuestion = async () => {
    if (!item.diff || item.diff.trim().length === 0) {
      setTeachError("There is no text diff to ask about.");
      return;
    }
    setAsking(true);
    setTeachError(null);
    try {
      const res = await request<{ question: string }>("voiceTeachQuestion", {
        id: item.resultId,
        diff: item.diff,
        explanation: item.explanation ?? "",
        lang: item.lang,
        level,
      });
      setQuestion(res.question);
    } catch (err) {
      setTeachError(errorText(err));
    } finally {
      setAsking(false);
    }
  };

  const submitAnswer = async () => {
    if (!question || answer.trim().length === 0) return;
    setSending(true);
    setTeachError(null);
    try {
      const res = await request<{ hint: string; explanation: string }>("voiceTeachFeedback", {
        id: item.resultId,
        diff: item.diff ?? "",
        question,
        answer: answer.trim(),
        lang: item.lang,
        level,
        explanation: item.explanation ?? "",
      });
      setHint(res.hint);
      setTeachExplanation(res.explanation);
      setRevealed(false);
    } catch (err) {
      setTeachError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="bg-card rounded-xl border p-3 shadow-sm">
      <div className="text-muted-foreground mb-2 flex items-center gap-2 text-xs">
        <GraduationCap className="size-3.5" />
        Explanation · {langLabel(item.lang)}
      </div>
      {item.summary && <p className="text-muted-foreground mb-2 text-xs">{item.summary}</p>}
      {item.error ? (
        <p className="text-destructive text-sm whitespace-pre-wrap">Could not explain the change: {item.error}</p>
      ) : (
        <div className="prose-chat text-sm">
          <Markdown remarkPlugins={[remarkGfm]} components={{ a: ({ children }) => <span className="text-brand">{children}</span>, img: ({ alt }) => <span>{alt}</span> }}>{item.explanation ?? ""}</Markdown>
        </div>
      )}
      {item.spoken && !item.error && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={playing} onClick={() => void speak(item.spoken ?? "")}>
            {playing ? <LoaderCircle className="animate-spin" /> : <Volume2 />}
            {playing ? "Speaking…" : "Read summary aloud"}
          </Button>
          {speechError && <span className="text-muted-foreground text-xs">Spoken reply unavailable: {speechError}. The text above is shown instead.</span>}
        </div>
      )}
      {item.files.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {item.files.map((file) => (
            <span key={file} className="bg-deep rounded-md border px-2 py-0.5 font-mono text-xs">{file}</span>
          ))}
        </div>
      )}
      {item.diff && item.diff.trim().length > 0 && (
        <details className="mt-3">
          <summary className="text-muted-foreground cursor-pointer text-xs">View diff</summary>
          <pre className="bg-deep mt-1 max-h-64 overflow-auto rounded-lg border py-2 font-mono text-xs leading-relaxed">
            {lines(item.diff).slice(0, 400).map((line, i) => (
              <div key={i} className={cn("min-w-fit px-3", line.startsWith("@@") ? "text-muted-foreground" : line.startsWith("+") ? "bg-add/10 text-add" : line.startsWith("-") ? "bg-destructive/10 text-destructive" : "")}>{line || " "}</div>
            ))}
          </pre>
        </details>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {item.explanation && (
          <Button size="sm" variant="outline" disabled={undoing} onClick={() => void undo()}>
            {undoing ? <LoaderCircle className="animate-spin" /> : <RotateCcw />}
            Undo this change
          </Button>
        )}
        {undoMessage && <span className="text-muted-foreground text-xs">{undoMessage}</span>}
      </div>
      {item.explanation && item.diff && !skipped && (
        <div className="mt-4 border-t pt-3">
          {question === null ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" disabled={asking} onClick={() => void askQuestion()}>
                {asking ? <LoaderCircle className="animate-spin" /> : <GraduationCap />}
                {asking ? "Preparing a question…" : "Teach me about this change"}
              </Button>
              <div className="flex items-center gap-1 text-xs">
                {(["beginner", "intermediate"] as const).map((value) => (
                  <button key={value} type="button" onClick={() => setLevel(value)}
                    className={cn("rounded-md border px-2 py-1", level === value ? "bg-accent text-foreground" : "text-muted-foreground")}>
                    {value === "beginner" ? "Beginner" : "Intermediate"}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-xs text-muted-foreground"><GraduationCap className="size-3.5" />Teach mode · {level}</div>
              <p className="text-sm font-medium whitespace-pre-wrap">{question}</p>
              {hint === null ? (
                <div className="flex gap-2">
                  <Input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Type your answer (or use the mic in the composer)"
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submitAnswer(); } }} />
                  <Button size="sm" disabled={sending || answer.trim().length === 0} onClick={() => void submitAnswer()}>
                    {sending ? <LoaderCircle className="animate-spin" /> : <Check />}Answer
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setSkipped(true)}>Skip</Button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="bg-muted/40 rounded-lg border p-2 text-sm whitespace-pre-wrap"><span className="text-muted-foreground block text-xs">Hint</span>{hint}</div>
                  {revealed ? (
                    <div className="bg-muted/40 rounded-lg border p-2 text-sm whitespace-pre-wrap"><span className="text-muted-foreground block text-xs">Explanation</span>{teachExplanation}</div>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" onClick={() => setRevealed(true)}>Show the explanation</Button>
                      <Button size="sm" variant="outline" onClick={() => setSkipped(true)}>Skip</Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {teachError && <p className="text-destructive mt-2 flex items-center gap-1 text-xs"><CircleAlert className="size-3.5" />{teachError}</p>}
        </div>
      )}
      {skipped && <p className="text-muted-foreground mt-3 text-xs">Teach mode skipped. You can keep working.</p>}
    </div>
  );
}
