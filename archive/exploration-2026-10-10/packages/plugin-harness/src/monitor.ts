/**
 * `Harness.Monitor:trace`: a dashboard tile that tells a harness run as it
 * happens, in words. It is a node of the document (placed on the dashboard,
 * saved with the graph) with no ports: the host running the harness pushes
 * what it sees (`push`), and the tile renders itself.
 *
 * The tile is built for someone who does not know the harness: one line in
 * large type says what the loop is doing NOW (the same stage that is lit in
 * the graph); under it the run stacks as cards, newest on top, one card per
 * decision (its stages as short sentences in the order they ran, then the
 * decision and its outcome) and one card per event (the intention), so the
 * history stays readable after the fact: the newest card is open, the
 * older ones fold to their result and open on a click. At the side, the
 * observed state over the decisions (two series named by the host, for
 * instance CO2 and speed) and what the agent said to the people.
 */
import { RuntimeNode, type ICartesian, type IOlink, type IPortDescriptor, type ISession, type Nullable } from "@spiky-panda/core";
import type { IRenderable } from "@spikypanda/nodeeditor";

export type MonitorEvent =
    | { kind: "intention"; id: string; description?: string; minute?: number; guard?: string; reasoner?: string }
    | { kind: "stage"; stage: string; status: "start" | "complete" | "error"; message?: string }
    /** One sentence for one stage, in the order the host wants them read; `now` is the sentence shown large. */
    | { kind: "narrate"; stage: string; text: string; now?: string; level?: "info" | "warn" | "error" }
    | { kind: "decision"; capabilityId: string; input: unknown; source: "policy" | "fallback"; rationale?: string }
    /** The tool call the decision made and what came back, as the host saw it on the wire. */
    | { kind: "call"; capabilityId: string; input: unknown; output: unknown; outcome: string; error?: string; latencyMs?: number }
    | { kind: "outcome"; outcome: string; error?: string; reward?: number }
    | { kind: "observation"; values: Record<string, number | string | boolean> }
    | { kind: "console"; level: "crew" | "ask" | "refusal" | "info" | "error"; message: string }
    | { kind: "reset" };

export interface MonitorSeries {
    key: string;
    label: string;
    color: string;
    min?: number;
    max?: number;
}

const STYLE_ID = "harness-monitor-style";
const CSS = `
.hm { font: 13px/1.4 ui-monospace, "Cascadia Mono", Consolas, monospace; color: #d6dde6; height: 100%; display: flex; gap: 14px; padding: 10px 12px; box-sizing: border-box; overflow: hidden; background: #171b22; }
.hm-main { flex: 1 1 66%; min-width: 0; display: flex; flex-direction: column; gap: 6px; overflow: hidden; }
.hm-side { flex: 0 0 32%; min-width: 220px; display: flex; flex-direction: column; gap: 6px; overflow: hidden; border-left: 1px solid #2c3541; padding-left: 12px; }
.hm-head { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
.hm-intention { font-weight: 700; font-size: 14px; color: #f2f5f8; text-transform: uppercase; letter-spacing: 0.04em; }
.hm-meta { color: #8b97a6; white-space: nowrap; font-size: 11px; }
.hm-desc { color: #aab4c0; max-height: 2.8em; overflow: hidden; font-size: 12px; }
.hm-cards { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 6px; padding-right: 4px; }
/* A card keeps its height: the list scrolls, a flex column would squeeze its children instead. */
.hm-card { flex: 0 0 auto; border: 1px solid #2c3541; background: #1d232c; border-radius: 3px; font-size: 12px; overflow: hidden; }
.hm-card.event { background: #232733; }
/* The card's head is its title band: green while the decision runs and once it is done, red when the harness stopped it, yellow for an event. */
.hm-card-head { display: flex; gap: 10px; align-items: baseline; padding: 7px 12px; cursor: pointer; user-select: none; background: #1f3d33; border-left: 5px solid #3fb08a; }
.hm-card.live .hm-card-head { background: #1f4a3b; border-left-color: #75e2ba; box-shadow: inset 0 0 0 1px #2f6f5a; }
.hm-card.event .hm-card-head { background: #3a3220; border-left-color: #e8c46a; }
.hm-card-head.failed { background: #3a1f1c; border-left-color: #e0574a; }
.hm-card-head.idle { background: #1d232c; border-left-color: #4f6d8a; }
.hm-card-head .title { font-size: 17px; line-height: 1.25; font-weight: 700; color: #dffbef; flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hm-card-head .title.warn { color: #f0b06a; }
.hm-card-head .title.error { color: #ffb3aa; }
.hm-card-head.idle .title { color: #8b97a6; font-weight: 500; }
.hm-card.event .hm-card-head .title { color: #f6e3a8; }
.hm-card-head .idx { color: #dffbef; opacity: 0.8; }
.hm-card-sub { display: flex; gap: 10px; align-items: baseline; padding: 5px 12px; }
.hm-card-head .idx { color: #75e2ba; font-weight: 700; min-width: 28px; }
.hm-card.event .hm-card-head .idx { color: #e8c46a; }
.hm-card-head .cap { color: #f2f5f8; font-weight: 700; font-size: 13px; }
.hm-card-head .src { color: #8b97a6; }
.hm-card-head .src.policy { color: #e8c46a; }
.hm-card-head .when { margin-left: auto; color: #6f7b89; font-size: 11px; white-space: nowrap; }
.hm-card-head .fold { color: #6f7b89; font-size: 11px; }
.hm-card-body { padding: 0 10px 6px 10px; }
.hm-card-desc { color: #aab4c0; }
.hm-step { display: flex; gap: 8px; padding: 1px 0; color: #c9d3de; }
.hm-step .n { flex: 0 0 22px; color: #75e2ba; font-weight: 700; text-align: right; }
.hm-step .s { flex: 0 0 116px; color: #8b97a6; }
.hm-step.warn { color: #f0b06a; }
.hm-step.error { color: #ffb3aa; }
.hm-step.current { background: #1d2a26; }
.hm-card .input { color: #aab4c0; margin-top: 3px; }
.hm-card .why { color: #aab4c0; font-style: italic; margin-top: 2px; }
.hm-card .call { margin-top: 4px; padding: 4px 8px; background: #151a21; border-left: 3px solid #4f6d8a; color: #c9d3de; }
.hm-card .call .tag { color: #9fd0ff; font-weight: 700; margin-right: 6px; }
.hm-card .call.refused { border-left-color: #f0b06a; }
.hm-card .call.refused .tag { color: #f0b06a; }
.hm-card .call.deny, .hm-card .call.error { border-left-color: #e0574a; }
.hm-card .call.deny .tag, .hm-card .call.error .tag { color: #ffb3aa; }
.hm-outcome { display: inline-block; padding: 2px 10px; border-radius: 3px; font-weight: 700; font-size: 13px; margin-left: 6px; }
.hm-outcome.completed { background: #1f3d33; color: #75e2ba; }
.hm-outcome.refused { background: #3a2a1c; color: #f0b06a; }
.hm-outcome.deny { background: #3a1f1c; color: #ffb3aa; }
.hm-outcome.stopped { background: #33203a; color: #dcaaff; }
.hm-outcome.report, .hm-outcome.ask { background: #22303d; color: #9fd0ff; }
.hm-outcome.error { background: #3a1f1c; color: #ffb3aa; }
.hm-side-title { font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: #8b97a6; }
.hm-values { display: flex; gap: 14px; font-size: 18px; font-weight: 700; }
.hm-values small { display: block; font-size: 10px; font-weight: 500; color: #8b97a6; letter-spacing: 0.1em; }
.hm-canvas { width: 100%; height: 56px; display: block; background: #12161c; border: 1px solid #2c3541; }
.hm-console { flex: 1; min-height: 40px; overflow: auto; font-size: 12px; }
.hm-line { padding: 2px 0; border-bottom: 1px dotted #242b34; color: #c9d3de; }
.hm-line .tag { display: inline-block; min-width: 50px; color: #8b97a6; text-transform: uppercase; font-size: 10px; letter-spacing: 0.1em; }
.hm-line.crew .tag { color: #9fd0ff; }
.hm-line.ask .tag { color: #e8c46a; }
.hm-line.refusal .tag { color: #f0b06a; }
.hm-line.error .tag { color: #ffb3aa; }
`;

interface Step {
    stage: string;
    text: string;
    level: "info" | "warn" | "error";
}

/** One card of the stack: an event (the intention) or a decision (its steps, then its result). */
interface Card {
    kind: "event" | "decision";
    /** Decisions are numbered from 1 over the run; events carry the minute. */
    index: number;
    intention: string;
    description?: string;
    minute?: number;
    at: number;
    /** The card's headline: the last sentence narrated for it (what the loop was doing, then what it decided). */
    title?: string;
    titleLevel?: "info" | "warn" | "error";
    steps: Step[];
    decision?: Extract<MonitorEvent, { kind: "decision" }>;
    call?: Extract<MonitorEvent, { kind: "call" }>;
    outcome?: Extract<MonitorEvent, { kind: "outcome" }>;
}

export class HarnessMonitorNode extends RuntimeNode implements IRenderable {
    public readonly renderableType = "Harness.Monitor:trace";
    public readonly inputPorts: ReadonlyArray<IPortDescriptor> = [];
    public readonly outputPorts: ReadonlyArray<IPortDescriptor> = [];

    /** The two series the strip draws; the host names them (the keys of its observation values). */
    public series: MonitorSeries[] = [
        { key: "co2Ppm", label: "CO2 ppm", color: "#75e2ba", min: 0, max: 6000 },
        { key: "speedPercent", label: "speed %", color: "#e8c46a", min: 0, max: 100 },
    ];
    /** The sentence shown when nothing runs. */
    public idleText = "waiting";

    private _host: HTMLElement | null = null;
    private _els: Record<string, HTMLElement> | null = null;
    private _canvas: HTMLCanvasElement | null = null;
    private _dirty = true;
    private _intention: Extract<MonitorEvent, { kind: "intention" }> | null = null;
    private _now: { text: string; level: "info" | "warn" | "error" } | null = null;
    /** Newest first. */
    private _cards: Card[] = [];
    private _decisionCount = 0;
    /** Cards the reader opened or closed by hand; the newest decision is open unless closed. */
    private _open = new Map<Card, boolean>();
    private _onCardsClick: ((e: MouseEvent) => void) | null = null;
    private _observations: Array<Record<string, number | string | boolean>> = [];
    private _console: Array<{ level: string; message: string }> = [];
    private _width = 0;

    public constructor(onsc: Nullable<IOlink[]> = null, opsc: Nullable<IOlink[]> = null, position?: ICartesian) {
        super(onsc, opsc, position);
    }

    /** What the host running the harness reports; rendered on the next tick. */
    public push(event: MonitorEvent): void {
        switch (event.kind) {
            case "reset":
                this._intention = null;
                this._now = null;
                this._cards = [];
                this._decisionCount = 0;
                this._open.clear();
                this._observations = [];
                this._console = [];
                break;
            case "intention":
                this._intention = event;
                this._now = null;
                this._cards.unshift({ kind: "event", index: event.minute ?? 0, intention: event.id, description: event.description, minute: event.minute, at: Date.now(), steps: [] });
                break;
            case "stage":
                // The graph's own signal; the host narrates on top of it. A new decision starts at `observe`: a new card on top.
                if (event.stage === "observe" && event.status === "start") {
                    this._decisionCount++;
                    this._cards.unshift({ kind: "decision", index: this._decisionCount, intention: this._intention?.id ?? "", minute: this._intention?.minute, at: Date.now(), steps: [] });
                    while (this._cards.length > 80) {
                        const dropped = this._cards.pop();
                        if (dropped) this._open.delete(dropped);
                    }
                }
                break;
            case "narrate": {
                const level = event.level ?? "info";
                const card = this._currentDecision();
                if (card) {
                    card.steps.push({ stage: event.stage, text: event.text, level });
                    card.title = event.now ?? event.text;
                    card.titleLevel = level;
                }
                this._now = { text: event.now ?? event.text, level };
                break;
            }
            case "decision": {
                const card = this._currentDecision();
                if (card) card.decision = event;
                break;
            }
            case "call": {
                const card = this._currentDecision();
                if (card) card.call = event;
                break;
            }
            case "outcome": {
                const card = this._currentDecision();
                if (card) card.outcome = event;
                break;
            }
            case "observation":
                this._observations.push(event.values);
                if (this._observations.length > 200) this._observations.shift();
                break;
            case "console":
                this._console.push({ level: event.level, message: event.message });
                if (this._console.length > 100) this._console.shift();
                break;
        }
        this._dirty = true;
        this._scheduleRepaint();
    }

    /** The decision in progress: the newest decision card (an event card may sit above it only before its first decision). */
    private _currentDecision(): Card | undefined {
        return this._cards.find((c) => c.kind === "decision");
    }

    /**
     * The dashboard repaints its tiles on the runner's animation loop, which
     * does not run for a harness (the harness runtime steps the graph, not
     * the studio's player): the tile repaints itself, coalescing the pushes
     * of one step. A timer rather than an animation frame: frames stop in a
     * hidden tab, and a run that ends while the page is not on screen must
     * still be on the tile when it comes back.
     */
    private _repaintScheduled = false;
    private _scheduleRepaint(): void {
        if (this._repaintScheduled || !this._host) return;
        this._repaintScheduled = true;
        setTimeout(() => {
            this._repaintScheduled = false;
            try {
                this.repaint();
            } catch (e) {
                console.error("[harness-monitor] repaint failed:", e);
            }
        }, 0);
    }

    public override fire(_session: ISession, _t: number): void {
        // No graph data: the tile is fed by the host through `push`.
    }

    public mountInto(host: HTMLElement): void {
        this._host = host;
        if (!document.getElementById(STYLE_ID)) {
            const style = document.createElement("style");
            style.id = STYLE_ID;
            style.textContent = CSS;
            document.head.appendChild(style);
        }
        host.innerHTML = "";
        const root = el("div", "hm");
        const main = el("div", "hm-main");
        const head = el("div", "hm-head");
        const intention = el("span", "hm-intention");
        const meta = el("span", "hm-meta");
        head.append(intention, meta);
        const desc = el("div", "hm-desc");
        const cards = el("div", "hm-cards");
        // A click on a card's head folds or opens it; the state survives repaints.
        this._onCardsClick = (ev: MouseEvent) => {
            const headEl = (ev.target as HTMLElement).closest(".hm-card-head") as HTMLElement | null;
            if (!headEl) return;
            const idx = Number(headEl.dataset.card);
            const card = this._cards[idx];
            if (!card || card.kind !== "decision") return;
            this._open.set(card, !this._isOpen(card, idx));
            this._dirty = true;
            this.repaint();
        };
        cards.addEventListener("click", this._onCardsClick);
        main.append(head, desc, cards);

        const side = el("div", "hm-side");
        const sideTitle = el("div", "hm-side-title");
        sideTitle.textContent = "the cabin";
        const values = el("div", "hm-values");
        const canvas = document.createElement("canvas");
        canvas.className = "hm-canvas";
        const consoleTitle = el("div", "hm-side-title");
        consoleTitle.textContent = "to the crew";
        const consoleEl = el("div", "hm-console");
        side.append(sideTitle, values, canvas, consoleTitle, consoleEl);

        root.append(main, side);
        host.appendChild(root);
        this._els = { intention, meta, desc, cards, values, console: consoleEl };
        this._canvas = canvas;
        this._dirty = true;
        this.repaint();
    }

    public unmountFrom(host: HTMLElement): void {
        if (this._els && this._onCardsClick) this._els.cards.removeEventListener("click", this._onCardsClick);
        host.innerHTML = "";
        this._host = null;
        this._els = null;
        this._canvas = null;
    }

    public onResize(width: number, _height: number): void {
        this._width = width;
        this._dirty = true;
        this._scheduleRepaint();
    }

    public repaint(): void {
        if (!this._dirty || !this._els || !this._host) return;
        this._dirty = false;
        const e = this._els;
        const it = this._intention;
        e.intention.textContent = it ? it.id.replace(/-/g, " ") : "idle";
        e.meta.textContent = it ? [it.minute !== undefined ? `minute ${it.minute}` : "", it.guard ? `guard ${it.guard}` : "", it.reasoner ?? ""].filter(Boolean).join("  |  ") : "";
        e.desc.textContent = it?.description ?? "";
        const keepScroll = e.cards.scrollTop;
        e.cards.innerHTML = this._cards.length
            ? this._cards.map((c, i) => this._renderCard(c, i)).join("")
            : `<div class="hm-card"><div class="hm-card-head idle"><span class="title">${escape(this._now?.text ?? this.idleText)}</span></div></div>`;
        e.cards.scrollTop = keepScroll;
        e.values.innerHTML = this.series.map((s) => `<span style="color:${s.color}">${this._lastValue(s.key)}<small>${escape(s.label)}</small></span>`).join("");
        e.console.innerHTML = this._console
            .slice(-30)
            .map((c) => `<div class="hm-line ${c.level}"><span class="tag">${escape(c.level)}</span>${escape(c.message)}</div>`)
            .join("");
        e.console.scrollTop = e.console.scrollHeight;
        this._drawSeries();
    }

    private _isOpen(card: Card, index: number): boolean {
        const chosen = this._open.get(card);
        if (chosen !== undefined) return chosen;
        return card === this._currentDecision() && index <= 1;
    }

    private _renderCard(c: Card, i: number): string {
        const when = new Date(c.at).toLocaleTimeString();
        if (c.kind === "event") {
            return (
                `<div class="hm-card event"><div class="hm-card-head" data-card="${i}"><span class="idx">${c.minute !== undefined ? `min ${c.minute}` : "event"}</span>` +
                `<span class="title">${escape(c.intention.replace(/-/g, " "))}</span><span class="when">${when}</span></div>` +
                (c.description ? `<div class="hm-card-body hm-card-desc">${escape(c.description)}</div>` : "") +
                `</div>`
            );
        }
        const live = c === this._currentDecision() && !c.outcome;
        const open = this._isOpen(c, i);
        const d = c.decision;
        const o = c.outcome;
        const outcomeClass = o ? o.outcome.replace(/\s.*/, "") : "";
        const title = c.title ?? (live ? "deciding..." : "no decision");
        const head =
            `<div class="hm-card-head${c.titleLevel === "error" ? " failed" : ""}" data-card="${i}"><span class="idx">#${c.index}</span>` +
            `<span class="title ${c.titleLevel ?? "info"}" title="${escape(title)}">${escape(title)}</span>` +
            `<span class="when">${when}</span><span class="fold">${open ? "▾" : "▸"}</span></div>` +
            `<div class="hm-card-sub">` +
            (d ? `<span class="cap">${escape(d.capabilityId)}</span><span class="src ${d.source}">${d.source === "policy" ? "learned replay" : "reasoned"}</span>` : `<span class="src">${live ? "in progress" : ""}</span>`) +
            (o ? `<span class="hm-outcome ${outcomeClass}">${escape(o.outcome)}</span>` : "") +
            `</div>`;
        if (!open) return `<div class="hm-card${live ? " live" : ""}">${head}</div>`;
        const steps = c.steps.map((s, k) => `<div class="hm-step ${s.level}${live && k === c.steps.length - 1 ? " current" : ""}"><span class="n">${k + 1}</span><span class="s">${escape(s.stage)}</span><span>${escape(s.text)}</span></div>`).join("");
        const call = c.call
            ? `<div class="call ${escape(c.call.outcome)}"><span class="tag">${escape(c.call.capabilityId)} ${c.call.outcome === "completed" ? "answered" : c.call.outcome}${c.call.latencyMs !== undefined ? ` in ${Math.round(c.call.latencyMs)} ms` : ""}:</span>${escape(c.call.error ?? summarizeValue(c.call.output))}</div>`
            : "";
        const result = d ? `<div class="input">${escape(compactJson(d.input))}</div>` + call + (d.rationale ? `<div class="why">${escape(d.rationale)}</div>` : "") + (o?.error && !c.call ? `<div class="why">${escape(o.error)}</div>` : "") : "";
        return `<div class="hm-card${live ? " live" : ""}">${head}<div class="hm-card-body">${steps}${result}</div></div>`;
    }

    private _lastValue(key: string): string {
        const last = this._observations[this._observations.length - 1];
        const v = last?.[key];
        return v === undefined ? "-" : typeof v === "number" ? String(Math.round(v)) : String(v);
    }

    private _drawSeries(): void {
        const canvas = this._canvas;
        if (!canvas) return;
        const w = Math.max(50, canvas.clientWidth || Math.round(this._width * 0.3) || 200);
        const h = 56;
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h);
        const n = this._observations.length;
        if (n < 2) return;
        for (const s of this.series) {
            const values = this._observations.map((obs) => (typeof obs[s.key] === "number" ? (obs[s.key] as number) : NaN));
            const finite = values.filter((v) => Number.isFinite(v));
            if (!finite.length) continue;
            const min = s.min ?? Math.min(...finite);
            const max = s.max ?? Math.max(...finite);
            const span = max - min || 1;
            ctx.strokeStyle = s.color;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            let started = false;
            values.forEach((v, i) => {
                if (!Number.isFinite(v)) return;
                const x = (i / (n - 1)) * (w - 4) + 2;
                const y = h - 3 - ((v - min) / span) * (h - 6);
                if (!started) {
                    ctx.moveTo(x, y);
                    started = true;
                } else ctx.lineTo(x, y);
            });
            ctx.stroke();
        }
    }
}

function el(tag: string, className: string): HTMLElement {
    const e = document.createElement(tag);
    e.className = className;
    return e;
}

function escape(s: string): string {
    return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

/**
 * What a tool answered, readable at a glance: the scalar fields of the
 * answer (numbers rounded, strings shortened), arrays and objects by their
 * size, the whole kept under a few hundred characters.
 */
function summarizeValue(value: unknown, limit = 560): string {
    if (value === null || value === undefined) return "no output";
    if (typeof value !== "object") return String(value);
    const parts: string[] = [];
    const scalar = (v: unknown): string | null => {
        if (v === null) return "null";
        if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
        if (typeof v === "boolean") return String(v);
        if (typeof v === "string") return v.length > 48 ? `"${v.slice(0, 45)}..."` : `"${v}"`;
        return null;
    };
    /** An object's scalar fields, up to `max` of them. */
    const fields = (o: Record<string, unknown>, max: number): string =>
        Object.entries(o)
            .map(([k, v]) => {
                const sv = scalar(v);
                return sv === null ? null : `${k}: ${sv}`;
            })
            .filter((x): x is string => x !== null)
            .slice(0, max)
            .join(", ");
    /** A list: its scalars, or its objects' first fields, a few of them. */
    const list = (a: unknown[]): string => {
        const shown = a.slice(0, 4).map((item) => (item && typeof item === "object" && !Array.isArray(item) ? `{${fields(item as Record<string, unknown>, 5)}}` : (scalar(item) ?? "...")));
        return `[${shown.join(", ")}${a.length > 4 ? `, +${a.length - 4}` : ""}]`;
    };
    if (Array.isArray(value)) return list(value);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const s = scalar(v);
        if (s !== null) parts.push(`${k}: ${s}`);
        else if (Array.isArray(v)) parts.push(`${k}: ${list(v)}`);
        else if (v && typeof v === "object") {
            const inner = Object.entries(v as Record<string, unknown>)
                .map(([ik, iv]) => {
                    const is = scalar(iv);
                    return is === null ? null : `${ik}: ${is}`;
                })
                .filter((x): x is string => x !== null)
                .slice(0, 6)
                .join(", ");
            parts.push(`${k}: {${inner}${inner ? "" : "..."}}`);
        }
    }
    const text = parts.join(", ");
    return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

/** `{"percent":40}` -> `percent: 40`, kept short. */
function compactJson(value: unknown): string {
    if (!value || typeof value !== "object") return String(value ?? "");
    const text = Object.entries(value as Record<string, unknown>)
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(", ");
    return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export const MONITOR_NODES = [{ type: "Harness.Monitor:trace", label: "Run monitor", ctor: HarnessMonitorNode }] as const;
