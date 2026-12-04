import { t, tr } from "./i18n.svelte";
import { bytes } from "./names";
import { Node, on, errText, errInfo } from "./api";
import { newId } from "./ids";
import { ComposerDraft, sendFiles, giveBack, mergeFiles, type Attachment } from "./composer.svelte";
import { afterSent, overLimits, asMessage } from "./draft";
import { Turn, ownBody, type Ev, type Request } from "./turn";
import { blockedIn } from "./blocked";
import { editsToReveal, localFiles, type Reveal } from "./ide";
import { shellBody } from "./shell";
import { who } from "./format";
import { normalizeRef, sameRef } from "./artifactref";

export type Msg = {
  id: string; from: string; to: string; thread: string; parent?: string; depth: number; state: string;
  body?: string; reply?: string; error?: string; error_code?: string; hint?: string; meta?: Record<string, string>;
  created_at: string; updated_at: string; finished_at?: string; files?: { name: string; type: string; size: number; reply?: boolean }[];
};
export type ShellRun = { id: string; chat: string; cmd: string; running: boolean; output: string; code: number; ms: number;
  cut?: boolean; timedOut?: boolean; stopped?: boolean; error?: string; sending?: boolean };
export type Module = { id: string; name: string; url: string };
export type Agent = { name: string; address: string; driver: string; node?: string; queued: number; running: number; process?: boolean; product?: string };
export type Chat = {
  key: string; kind: "thread" | "session" | "cloud"; agent?: string; agents?: string[]; parent?: string; title: string; cwd?: string; repo?: string;
  thread?: string; session?: string; session_agent?: string; sandbox?: string; status?: string; updated: string;
  messages?: number; running?: number; queued?: number; failed?: number; folder?: string; cloud_agent?: string;
};
export type Folder = { id: string; name: string; pos: number; chats: string[] };
export type Option = { id: string; name: string; category?: string; current: string; values: { value: string; name: string; description?: string; group?: string }[] };
export type Options = { agent: string; options: Option[]; commands?: { name: string; description?: string }[] };
export type CloudAgent = { ref: string; name: string; description?: string; revision: number };
/** A conversation started elsewhere, read back: what the user said, and the turn that answered. */
export type Segment = { user: string; turn: Turn };

export const final = (s: string) => s === "done" || s === "failed" || s === "cancelled" || s === "expired";

/** Where a new task runs, which agent, in which directory. */
export type Draft = { where: "mac" | "cloud"; agent: string; cloudAgent: string; cwd: string; repo: string };
/** What the composer sends with, chosen for one agent ("" is the agent's own default). */
export type Settings = { model: string; effort: string; mode: string };
/** Which of an agent's options each setting is. */
const settingCats: Record<keyof Settings, string> = { model: "model", effort: "thought_level", mode: "mode" };
/** The node's limits on what a message carries (GET /v1/health). */
export type Limits = { max_body: number; max_files: number; max_files_size: number };

/** A page of a message's events, as the node gives them at most (store.MaxPage): a full page means
 * there may be more. */
export const eventsPage = 500;
/** How many turns of chats left are kept to be shown at once when opened again. */
const keptTurns = 40;
/** Codes of a stream that will not come back by asking again. */
const lasting = new Set(["not_found", "invalid", "refused", "unsupported"]);
/** How many times a broken stream is asked again (1 s, 2 s, … 30 s apart) before it is given up. */
const followTries = 6;

export type PreviewEvent = { kind: string; message?: string; source?: string; line?: number; col?: number; stack?: string; url?: string; title?: string; main_frame?: boolean };
export type PanelTab = "activity" | "changes" | "terminal" | "prs" | "preview" | "artifacts";
function savedFollow(): boolean { try { return localStorage.getItem("ide-follow") !== "0"; } catch { return true; } }
function savedPanel(): boolean { try { return localStorage.getItem("panel-open") !== "0"; } catch { return true; } }
const panelTabs: PanelTab[] = ["activity", "changes", "terminal", "prs", "preview", "artifacts"];
/** An artifact to show: a reply's attachment, or a file of this Mac a reply links to. */
export type ArtifactRef = { msg?: string; name: string; path?: string; base?: string };
function savedTab(): PanelTab {
  try { const v = localStorage.getItem("panel-tab") as PanelTab; if (savedTabs().includes(v)) return v; } catch {}
  return savedTabs()[0] ?? "activity";
}
function savedTabs(): PanelTab[] {
  try {
    const v = JSON.parse(localStorage.getItem("panel-tabs") ?? "null");
    if (Array.isArray(v)) return [...new Set(v.filter((x): x is PanelTab => panelTabs.includes(x)))];
  } catch {}
  return ["activity"];
}

class App {
  conn = $state<{ ok: boolean; error?: string; url?: string; node?: string; you?: string; app?: string; nodeVersion?: string } | null>(null);
  agents = $state<Agent[]>([]);
  chats = $state<Chat[]>([]);
  folders = $state<Folder[]>([]);
  partial = $state<string[]>([]);
  loadingChats = $state(false);
  chat = $state<Chat | null>(null);      // the open chat (null: a new task)
  thread = $state<string>("");           // its acpost thread, once there is one
  msgs = $state<Msg[]>([]);
  history = $state<Segment[]>([]);       // a session's or sandbox's conversation before acpost
  historyLoading = $state(false);
  turns = $state<Record<string, Turn>>({});
  // Turns read before, kept when their chat is left: opened again, a turn goes on from the last
  // event it has (an agent working for hours is not read again from its first event). Most recent last.
  private kept = new Map<string, Turn>();
  rev = $state(0);
  focus = $state<string>("");
  tab = $state<PanelTab>(savedTab());
  /** The right panel's open tabs, in order (the + adds one, × closes it); kept between launches. */
  tabs = $state<PanelTab[]>(savedTabs());
  openTab(k: PanelTab) {
    if (!this.tabs.includes(k)) { this.tabs = [...this.tabs, k]; this.saveTabs(); }
    this.showTab(k);
    this.setPanel(true);
  }
  /** The terminal, from wherever the person is: beside the IDE (or a module) there is no panel, so
   *  the chat's own view is shown with it. Asked for again while it is shown, the panel hides. */
  terminal() {
    if (this.view === "chat" && this.panel && this.tab === "terminal" && this.tabs.includes("terminal")) { this.setPanel(false); return; }
    if (this.view !== "chat") this.view = "chat";
    this.openTab("terminal");
  }
  closeTab(k: PanelTab) {
    const i = this.tabs.indexOf(k);
    if (i < 0) return;
    this.tabs = this.tabs.filter(x => x !== k);
    if (this.tab === k) this.showTab(this.tabs[Math.min(i, this.tabs.length - 1)] ?? "activity");
    this.saveTabs();
  }
  private saveTabs() { try { localStorage.setItem("panel-tabs", JSON.stringify(this.tabs)); } catch {} }
  /** Shows an open tab (the one shown is kept between launches too). */
  showTab(k: PanelTab) {
    this.tab = k;
    try { localStorage.setItem("panel-tab", k); } catch {}
  }
  /** The right panel shown (kept between launches: hidden stays hidden). */
  panel = $state(savedPanel());
  setPanel(on: boolean) {
    this.panel = on;
    try { localStorage.setItem("panel-open", on ? "1" : "0"); } catch {}
  }
  view = $state<"chat" | "usage" | "settings" | "board" | "wiki" | "artifacts" | "ide" | `mod:${string}`>("chat");
  /** The modules: views the person added (a web page beside the chat, as the IDE is). */
  modules = $state<Module[]>([]);
  /** The module shown, if one is. */
  get module(): Module | null {
    const v = this.view;
    return v.startsWith("mod:") ? this.modules.find(m => "mod:" + m.id === v) ?? null : null;
  }
  /** The chat is a column beside something that takes the window (the IDE, a module): no sidebar,
   * no right panel. */
  get beside(): boolean { return this.view === "ide" || !!this.module; }
  /** The section Settings opens at next ("": its first). */
  settingsAt = $state("");
  /** Why a module's page did not load (by module), until one does. */
  moduleErr = $state<Record<string, string>>({});
  noteModule(e: { id: string; kind: string; message?: string }) {
    if (!e?.id) return;
    const { [e.id]: _was, ...rest } = this.moduleErr;
    this.moduleErr = e.kind === "load" ? { ...rest, [e.id]: e.message || t("The page did not load") } : rest;
  }
  /** The list as the app keeps it. Not read (a file that does not parse, no answer): the list
   * shown stays, and why is said; a module is taken as removed only by a list that was read. */
  async loadModules() {
    let got: Module[];
    try { got = ((await Node.Modules()) ?? []) as any; } catch (e) { this.error = errText(e); return; }
    this.modules = got;
    if (this.view.startsWith("mod:") && !this.module) this.view = "chat"; // the one shown was removed
  }
  /** In the IDE: a file the agent just edited is shown there, as a diff (kept between launches). */
  ideFollow = $state(savedFollow());
  setIdeFollow(on: boolean) {
    this.ideFollow = on;
    try { localStorage.setItem("ide-follow", on ? "1" : "0"); } catch {}
  }
  private revealed = new Set<string>(); // the calls whose edits were shown ("message:call")
  private followedAt = new Map<string, number>(); // when each message's events began to be followed
  /** The folder the IDE has open: the chat's, a new task's, or home. */
  /** The requests of message id still waiting for a person: none once its turn ended (stopped, done,
   * failed — the node gave up on them, whether or not their end reached the app). */
  waitingIn(id: string): Request[] {
    const m = this.msgs.find(x => x.id === id);
    if (m && final(m.state)) return [];
    return this.turns[id]?.waiting() ?? [];
  }
  ideFolder(): string { return this.chatCwd() || this.draft.cwd || this.home; }
  /** Shows an edit in the IDE (its diff when the edit's text is whole, else the file). */
  revealInIDE(r: Reveal, agent = "", asked = false) {
    const folder = this.ideFolder();
    if (!folder) return;
    // One after another, in the order asked (each call to the app runs on its own: a slow one
    // would be written after the next, and an older edit shown over a newer).
    const title = agent ? who(agent).name : "";
    // asked: the person clicked the file, and is told when it cannot be shown; following the agent
    // is quiet about it.
    this.revealing = this.revealing.then(() => Node.IDEReveal(folder, r.path, r.old, r.new, false, title)).catch(e => { if (asked) this.error = errText(e); });
  }
  private revealing: Promise<unknown> = Promise.resolve();
  playbooks = $state<{ name: string; body: string }[]>([]);
  quote = $state("");     // text to put in the composer (⌘L)
  /** What the person ran from the composer ("!command"), by the chat it was run in (kept while the
   * app runs). */
  shells = $state<ShellRun[]>([]);
  /** The draft each run was made from: its card goes where that draft goes, whatever key the draft
   * has by then (a new task whose first message is still going is no longer "new"). */
  private shellOwner = new Map<string, ComposerDraft>();
  // Where each run's output would go, as it was when the command was asked: sent without being
  // asked only there (what a command printed is the person's; where it goes is what they saw).
  // Sent by itself only if nothing of it changed by the time it ended: the conversation (a new
  // task that became a thread meanwhile is a change: its card waits) and whom it is said to.
  private shellDest = new Map<string, string>();
  /** Runs the person asked to stop: never sent by themselves, whatever the run's end says. */
  private shellStopped = new Set<string>();
  private shellTo(): string { return this.shellGoes() + "\u0000" + this.shellWho(); }
  // Each run's own request to the agent and its key: sent again as it was (its answer lost, other
  // messages sent meanwhile) it has the same key, and the node has it once; sent elsewhere, another.
  private shellReq = new Map<string, { key: string; what?: string }>();
  /** Where a message of the open conversation goes now: the task's place, agent and directory, or
   * the chat, its thread and whom it is said to. */
  private shellGoes(): string {
    return !this.chat && !this.thread ? "new\u0000" + this.destNow() : ["chat", this.chat?.key ?? "", this.thread, this.target].join("\u0000");
  }
  /** Whom a message of the open conversation is said to now: a new task's agent, a chat's chosen. */
  private shellWho(): string {
    if (this.chat || this.thread) return this.target;
    const d = this.draft;
    return d.where === "cloud" ? d.cloudAgent : d.agent;
  }
  /** (By the key its draft has now: a session whose draft moved to its thread shows that thread's.) */
  shellsHere(): ShellRun[] { const k = this.draftOf().key; return this.shells.filter(s => s.chat === k); }
  /** Why a command cannot be run from this chat ("" when it can): it runs on this Mac, in the
   * chat's directory — not for a chat whose files are elsewhere (a cloud sandbox's, an agent of
   * another node, the app on a node of another machine), where the same path here is another
   * directory, if any. */
  shellRefused(): string {
    if (this.conn?.url && !this.conn.url.startsWith("unix://")) return t("The app is on another node: a command would run on this Mac");
    // A new task: where the task is set to run (the chat's agent of before says nothing of it).
    if (!this.chat && !this.thread) {
      if (this.draft.where === "cloud") return t("This chat's files are in a cloud sandbox: a command would run on this Mac");
      return this.draft.agent.includes("@") ? t("This chat's agent is on another node: a command would run on this Mac") : "";
    }
    // The conversation's own agent (its first message's, the chat's): where its directory is. Who
    // the next message goes to (another agent called into it) does not move its files.
    // (Its first message is the one the thread is named after; not on screen — a long thread shows
    // its latest — the chat's own agent says it.)
    const to = this.shellRoot()?.to ?? this.chat?.agent ?? this.target;
    if (this.chat?.kind === "cloud" || to.startsWith("agent:sb_")) return t("This chat's files are in a cloud sandbox: a command would run on this Mac");
    if (to.includes("@")) return t("This chat's agent is on another node: a command would run on this Mac");
    // A chat whose directory the app does not know (started elsewhere without one: it runs in its
    // agent's own): not the home directory instead.
    // (Known whole: "." or another path that depends on where the node runs is not a place here.)
    if (!this.shellCwd().startsWith("/")) return t("This chat's directory is not known here: nothing was run");
    return "";
  }
  /** Where a command of the open conversation runs: the chat's directory; a new task's chosen one
   * (the home directory when none is, as the task's setup shows). */
  shellCwd(): string {
    if (!this.chat && !this.thread) return this.draft.cwd || this.home;
    // The conversation's own directory: its first message's, else the chat's as the node lists it
    // (never a later message's of another participant).
    // As the node lists the chat (where its session runs: a thread of a task may name another
    // directory than the task's session is in); a thread not listed yet, its first message's.
    const listed = this.chat && (!this.thread || this.chat.thread === this.thread) ? this.chat.cwd : "";
    const m = this.shellRoot();
    return listed || m?.meta?.acp_session_cwd || m?.meta?.acp_cwd || "";
  }
  /** The open thread's first message (the one it is named after), when it is on screen. */
  private shellRoot(): Msg | undefined {
    const id = this.thread || this.chat?.thread;
    return id ? this.msgs.find(m => m.id === id) : undefined;
  }
  /** Runs the person's command in the chat's directory and tells the chat's agent of it: the
   * command and what it printed go to the agent as a message once it ended (what is not to be
   * told is run in the terminal). While it runs it is shown in the chat, and can be stopped. */
  async runShell(cmd: string) {
    const owner = this.draftOf(), cwd = this.shellCwd(); // where it is run from, as it was when asked
    const run: ShellRun = { id: newId(), chat: owner.key, cmd, running: true, output: "", code: 0, ms: 0 };
    this.shells = [...this.shells, run];
    this.shellOwner.set(run.id, owner);
    this.shellDest.set(run.id, this.shellTo());
    try {
      const r: any = await Node.Shell(run.id, cmd, cwd);
      this.setShell(run.id, { running: false, output: r?.output ?? "", code: r?.code ?? 0, ms: r?.ms ?? 0, cut: !!r?.cut, timedOut: !!r?.timed_out, stopped: !!r?.stopped });
    } catch (e) { this.setShell(run.id, { running: false, error: errText(e) }); return; } // not run: nothing to tell
    // One the person stopped is theirs to send or drop.
    if (!this.shellStopped.has(run.id) && !this.shells.find(s => s.id === run.id)?.stopped) await this.sendShell(run.id, true);
  }
  private setShell(id: string, p: Partial<ShellRun>) { this.shells = this.shells.map(s => (s.id === id ? { ...s, ...p } : s)); }
  /** Sends a run to the chat's agent; sent, its card gives way to the message. `auto`: as the run
   * ended, without being asked — only while its chat is the one open and no message of the
   * person's is waiting to be sent again from it (then the card stays, with its button). */
  async sendShell(id: string, auto = false): Promise<boolean> {
    const r = this.shells.find(s => s.id === id);
    if (!r || r.running || r.sending) return false;
    // Where it goes is what the person saw when it was asked (auto) or when they pressed the button:
    // whatever is chosen while it waits for a message going before it, it is not sent there.
    const want = auto ? this.shellDest.get(id) : this.shellTo();
    const owner = this.shellOwner.get(id); // and from whose draft: carried to another while it waits, it waits for the person
    this.setShell(id, { sending: true });
    try {
      // After a message of the person's that is going now (a new task's first: the run is told in
      // the thread it makes).
      for (let d = this.shellOwner.get(id); d?.busy; d = this.shellOwner.get(id)) await new Promise(f => setTimeout(f, 30));
      const d = this.shellOwner.get(id);
      if (!d || !this.shells.some(s => s.id === id)) return false; // removed meanwhile
      if (d !== owner || (auto && this.shellDest.get(id) !== want)) { if (!auto) this.error = t("The chat changed while the command waited: send it again"); return false; }
      if (this.draftOf() !== d) { if (!auto) this.error = t("Open the chat the command was run in to send it"); return false; }
      if (auto && d.sending && d.sending.typed !== undefined) return false;
      // Another conversation, agent, place or directory by now: the person sends it there themselves.
      if (!want || want !== this.shellTo()) { if (!auto) this.error = t("The chat changed while the command waited: send it again"); return false; }
      const at = { ...this.sendAt(d), own: this.shellReq.get(id) ?? this.shellReq.set(id, { key: newId() }).get(id)! };
      d.busy = true;
      let ok = false;
      try { ok = await this.send(shellBody(r.cmd, r.output, r, at.limits?.max_body ?? 0), [], d, undefined, at); } finally { d.busy = false; }
      if (ok) this.dropShell(id);
      // Not sent, and a new task was started meanwhile (its draft is on no screen): the run goes to
      // the new task's, to be sent from there or removed — as a message's text does (submit).
      else if (![...this.draftMap.values()].includes(d)) this.moveDraft(d, "new");
      return ok;
    } finally { this.setShell(id, { sending: false }); }
  }
  stopShell(id: string) { this.shellStopped.add(id); Node.ShellStop(id).catch(() => {}); }
  dropShell(id: string) { this.shells = this.shells.filter(s => s.id !== id); this.shellOwner.delete(id); this.shellDest.delete(id); this.shellReq.delete(id); this.shellStopped.delete(id); }
  /** The runs made from draft d are shown in chat `to` (owner: the draft they belong to from now). */
  private moveShells(d: ComposerDraft, to: string, owner = d) {
    // Moved, a run is no longer where it was asked: it waits for the person to send it.
    for (const [id, o] of this.shellOwner) if (o === d) this.shellDest.delete(id);
    this.shells = this.shells.map(s => (this.shellOwner.get(s.id) === d ? { ...s, chat: to } : s));
    if (owner !== d) for (const [id, o] of this.shellOwner) if (o === d) this.shellOwner.set(id, owner);
  }
  palette = $state(false); // ⌘K
  /** Something of the page is drawn over the window (a menu, a dialog): the native panes (the IDE,
   * a module) hide meanwhile, or they would be over it. */
  get overlay(): boolean { return this.palette || this.viewMenu || this.permissionsFor !== null; }
  /** /permissions open: the folder whose Claude Code rules are shown, or null. */
  permissionsFor = $state<string | null>(null);
  /** The tab /permissions opens on: what auto mode blocked, when the chat has any (as Claude Code). */
  permissionsTab = $state<"recent" | "allow" | "ask" | "deny" | "dirs">("allow");
  /** What auto mode refused in the open chat: its turns (each with the agent it was), and a
   * session's history from before acpost (its agent's). */
  blockedHere() {
    return blockedIn([
      ...this.msgs.filter(m => this.turns[m.id]).map(m => [m.id, this.turns[m.id], m.to] as [string, Turn, string]),
      ...this.history.map((h, i) => ["history:" + i, h.turn, this.chat?.agent ?? ""] as [string, Turn, string]),
    ]);
  }
  /** Sends a message the app words for the person (an approval of what auto mode blocked) to whom
   * the open chat is addressed, beside the draft (its text is the person's, left as it is). One
   * try, a key of its own: not sent, it is said, and asked again by the person. */
  async sendNote(body: string): Promise<boolean> {
    const d = this.draftOf();
    if (!this.chat && !this.thread) return false; // a new task's thread is a chat before the list has it
    if (d.busy) { this.error = t("A message of this chat is being sent: try again when it went"); return false; }
    const at = { ...this.sendAt(d), own: { key: newId() } };
    d.busy = true;
    try { return await this.send(body, [], d, undefined, at); } finally { d.busy = false; }
  }
  /** Opens /permissions for the chat's folder: on what auto mode blocked in it, when it blocked
   * anything (as Claude Code does), else on the rules that allow. */
  openPermissions(tab?: App["permissionsTab"]) {
    const any = this.blockedHere().length > 0;
    this.permissionsTab = tab ?? (any ? "recent" : "allow");
    this.permissionsFor = this.ideFolder();
  }
  /** Whether an agent is Claude Code (its rules are its settings files): by the program behind it. */
  isClaude(addr: string): boolean {
    // This node's ACP agents (their settings files are this Mac's); `node` names this node too.
    const a = this.localAgents().find(x => x.address === addr);
    return !!a && /claude/i.test(a.product || a.name);
  }
  viewMenu = $state(false); // the title bar's view menu open
  asking = $state<any[]>([]); // approvals waiting
  theme = $state<"light" | "dark" | "system">("light");
  target = $state<string>("");
  /** Who the person chose to answer next in a thread (kept while the app runs, like its draft). */
  private chosen = new Map<string, string>();
  /** How many times the person chose in a thread: a send that answers after another choice (even
   * one back to the same agent) does not change who answers. */
  private picked = new Map<string, number>();
  private picks(thread: string): number { return this.picked.get(thread) ?? 0; }
  draft = $state<Draft>({ where: "mac", agent: "agent:claude", cloudAgent: "", cwd: "", repo: "" });
  /** Each agent's settings (a Claude model is not a Codex one). */
  settings = $state<Record<string, Settings>>({});
  limits = $state<Limits | null>(null);
  /** Messages whose stream stopped for good (or whose events could not be read): why. */
  broken = $state<Record<string, string>>({});
  options = $state<Record<string, Options>>({});
  cloudAgents = $state<CloudAgent[]>([]);
  home = $state("");
  error = $state("");
  /** The messages followed: the listener's off, and the subscription's generation (Follow and
   * Unfollow carry it; the app lets only a message's newest generation change its stream, so calls
   * that Wails runs out of order end as asked last). */
  private unsub = new Map<string, { off: () => void; sub: number }>();
  /** Bumped each time the screen changes chat: an answer to a call made before is not this chat's. */
  private gen = 0;

  /** When the app first saw each message running (its own times say when it was sent or changed). */
  runningSince = new Map<string, number>();
  seenRunning(id: string): number {
    let t = this.runningSince.get(id);
    if (t === undefined) { t = Date.now(); this.runningSince.set(id, t); }
    return t;
  }

  /** Where this node's chat list is kept between launches: by node, address and who. */
  chatsKey() {
    return "chats:" + [this.conn?.node, this.conn?.url, this.conn?.you].map(v => v ?? "").join("|");
  }

  async connect() {
    let c: any;
    try { c = await Node.Status(); } catch (e) { c = { ok: false, error: errText(e) }; } // the app's side failed: shown as the node down
    const back = this.conn !== null && !this.conn.ok && c.ok;
    this.conn = { ok: c.ok, error: c.error, url: c.url, node: c.status?.node, you: c.status?.you, app: c.app, nodeVersion: c.status?.version };
    if (!c.ok) return;
    if (c.status?.limits) this.limits = c.status.limits;
    try { await this.connected(); } catch (e) { this.error = errText(e); }
    // The node back after it was lost: the open chat's turns still running are followed again.
    if (back) for (const m of this.msgs) if (!final(m.state)) this.watch(m);
  }

  private async connected() {
    // This node's list as it was last time, at once; its answer replaces it.
    try {
      const saved = JSON.parse(localStorage.getItem(this.chatsKey()) ?? "null");
      if (saved?.items && !this.chats.length) { this.chats = saved.items; this.folders = saved.folders ?? []; }
    } catch {}
    this.home = await Node.Home();
    if (!this.draft.cwd) this.draft.cwd = this.home;
    await Promise.all([this.loadAgents(), this.loadChats(), this.loadCloudAgents(), this.loadPlaybooks(), this.loadModules(), this.watchAsking()]);
    const local = this.localAgents();
    if (!local.some(a => a.address === this.draft.agent) && local[0]) this.draft.agent = local[0].address;
    this.loadOptions(this.draft.agent);
  }

  localAgents() { return this.agents.filter(a => a.driver === "acp"); }

  async loadAgents() {
    try { this.agents = (await Node.Agents()) as any; } catch (e) { this.failed(e); }
  }

  /** A call failed: said, and a node that stopped answering is shown as down (the app's polling
   * then connects again, and follows what still runs). */
  private failed(e: unknown) {
    const code = errInfo(e).code;
    if ((code === "node_down" || code === "unavailable") && this.conn?.ok) this.conn = { ...this.conn, ok: false, error: errText(e) };
    else this.error = errText(e);
  }

  /** The cloud: "" none configured, "ok", or "down" (configured, not answering: cloudError says why;
   * the catalogue last seen stays, so it can be chosen once it is back). */
  cloudState = $state<"" | "ok" | "down">("");
  cloudError = $state("");
  async loadCloudAgents() {
    try {
      const cat: any = await Node.CloudAgents();
      if (!cat?.configured) { this.cloudState = ""; this.cloudAgents = []; if (this.draft.where === "cloud") this.draft.where = "mac"; return; }
      this.cloudAgents = cat.items ?? [];
      this.cloudState = "ok"; this.cloudError = "";
      try { localStorage.setItem("cloud-agents", JSON.stringify(this.cloudAgents)); } catch {}
      if (!this.draft.cloudAgent && this.cloudAgents[0]) this.draft.cloudAgent = this.cloudAgents[0].ref;
    } catch (e) {
      // A node with no cloud answers without an error: an error is the configured cloud failing.
      this.cloudState = "down";
      this.cloudError = tr(errInfo(e).message); // the reason only: "down" is said by the app
      if (!this.cloudAgents.length) try { this.cloudAgents = JSON.parse(localStorage.getItem("cloud-agents") ?? "[]"); } catch {}
    }
  }

  private wasRunning = new Map<string, number>();
  private asked = new Set<string>(); // approvals notified, of those asking now

  /** A notification of the system, when the app is not in front (and the user wants them). */
  notify(title: string, body: string) {
    let on = true;
    try { on = localStorage.getItem("notify") !== "0"; } catch {}
    // Whether the window is in front is the app's side to say (the page may think it has the focus
    // while the app is in the background): it shows the notification only when it is not.
    if (on) Node.Notify(title, body).catch(() => {});
  }

  /** What waits for the user: approvals asked (notified once each). */
  async watchAsking() {
    try {
      const reqs = ((await Node.Asking()) ?? []) as any[];
      this.asking = reqs;
      // Those still asking are remembered (one answered is no longer: the set does not grow).
      const now = new Set<string>();
      for (const r of reqs) {
        const id = r.request_id ?? r.id;
        if (!id) continue;
        now.add(id);
        if (!this.asked.has(id)) this.notify(t("Needs approval"), r.title || t("An agent asks"));
      }
      this.asked = now;
    } catch {}
  }

  private chatsAsked = 0;
  async loadChats() {
    // Lists asked at once answer in any order: only the last asked is kept.
    const my = ++this.chatsAsked;
    this.loadingChats = true;
    try {
      const c: any = await Node.Chats();
      if (my !== this.chatsAsked) return;
      // A thread that ran and does not now: its turn ended. (Only the chats listed now are kept.)
      const running = new Map<string, number>();
      for (const ch of (c.items ?? []) as Chat[]) {
        if (ch.kind !== "thread") continue;
        const was = this.wasRunning.get(ch.key) ?? 0;
        if (was > 0 && !ch.running && !ch.queued) this.notify(ch.failed ? t("Failed") : t("Done"), ch.title);
        running.set(ch.key, (ch.running ?? 0) + (ch.queued ?? 0));
      }
      this.wasRunning = running;
      this.chats = c.items ?? [];
      this.linkDrafts(this.chats);
      try { localStorage.setItem(this.chatsKey(), JSON.stringify({ items: this.chats, folders: c.folders ?? [] })); } catch {}
      // A new task's thread, once listed, is the open chat (its session, to fork, comes with it).
      if (this.thread && (!this.chat || this.chat.key === "thread:" + this.thread)) {
        const mine = this.chats.find(x => x.key === "thread:" + this.thread);
        if (mine) this.chat = mine;
      }
      this.folders = c.folders ?? [];
      this.partial = c.partial ?? [];
    } catch (e) { if (my === this.chatsAsked) this.failed(e); }
    if (my === this.chatsAsked) this.loadingChats = false;
  }

  // An agent's choices (model, effort, mode, commands): the ones seen last time at once (asking a
  // fresh agent process takes seconds), then the agent's answer.
  private optionsAsked = new Set<string>();
  async loadOptions(agent: string) {
    if (!agent || this.optionsAsked.has(agent) || !this.localAgents().some(a => a.address === agent)) return;
    this.optionsAsked.add(agent);
    if (!this.options[agent]) try {
      const kept = JSON.parse(localStorage.getItem("options:" + agent) ?? "null");
      if (kept) this.options = { ...this.options, [agent]: kept };
    } catch {}
    try {
      const got = (await Node.Options(agent)) as any;
      this.options = { ...this.options, [agent]: got };
      try { localStorage.setItem("options:" + agent, JSON.stringify(got)); } catch {}
    } catch { this.optionsAsked.delete(agent); /* the agent may not start: asked again next time */ }
  }

  /** Recent directories of the user's chats, newest first. */
  recentDirs(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of this.chats) if (c.cwd && !seen.has(c.cwd)) { seen.add(c.cwd); out.push(c.cwd); }
    return out.slice(0, 12);
  }

  private reset() {
    this.gen++;
    this.historyLoading = false;
    this.broken = {};
    this.artifact = null; // artifacts are the chat's
    this.openedArtifacts = [];
    for (const [id, { off, sub }] of this.unsub) { off(); Node.Unfollow(id, sub); }
    this.unsub.clear();
    for (const [id, t] of Object.entries(this.turns)) { this.kept.delete(id); this.kept.set(id, t); }
    while (this.kept.size > keptTurns) this.kept.delete(this.kept.keys().next().value!);
    this.followedAt.clear(); // another chat (or this one opened again): what it did meanwhile is not shown in the IDE
    this.msgs = [];
    this.history = [];
    this.turns = {};
    this.focus = "";
    this.thread = "";
    if (!this.beside) this.view = "chat"; // in the IDE or a module, another chat opens beside it
  }

  /** A new task. */
  newTask() {
    this.reset();
    // A draft of its own: a send still going owns the last one (its answer edits that, not this).
    // What was typed carries over, unless it is what is being sent.
    const old = this.draftMap.get("new"), d = new ComposerDraft("new");
    // (As typed it stays as typed: the same text, carried, is still the person's own.)
    if (old && !old.busy) { d.put(old.text, old.own); d.files = old.files; old.forward(d); }
    // What was run from the task before: with its text, in this one; a task whose first message is
    // still going keeps its runs to itself (shown in its thread once it is one).
    if (old) this.moveShells(old, old.busy ? "sending:" + newId() : "new", old.busy ? old : d);
    this.draftMap.set("new", d);
    this.drafts++;
    this.chat = null;
  }

  async open(chat: Chat) {
    this.linkDrafts([chat]);
    this.reset();
    this.chat = chat;
    this.target = chat.agent ?? "";
    if (chat.kind === "thread" && chat.thread) {
      await this.openThread(chat.thread);
      return;
    }
    this.historyLoading = true;
    try {
      const evs = (chat.kind === "cloud"
        ? await Node.CloudHistory(chat.sandbox!)
        : await Node.SessionHistory(chat.agent!, chat.session!, chat.cwd ?? "")) as any as Ev[];
      if (this.chat?.key !== chat.key) return;
      this.history = segments(evs ?? []);
    } catch (e) { if (this.chat?.key !== chat.key) return; this.error = errText(e); }
    this.historyLoading = false;
    this.loadOptions(this.target);
  }

  private async openThread(thread: string) {
    this.thread = thread;
    try {
      const ms = ((await Node.Thread(thread)) ?? []) as any as Msg[];
      if (this.thread !== thread) return;
      // What the screen got meanwhile (a message sent, a state streamed) is newer than a list
      // asked before it: merged, never dropped.
      this.msgs = mergeMsgs(ms, this.msgs);
      for (const m of this.msgs) this.watch(m);
      this.focus = ms[ms.length - 1]?.id ?? "";
      // The next message goes to whoever was asked last (a chat of several agents); the person
      // chooses another in the composer.
      // Chosen here before (a draft left unsent keeps who it is for): that one. Only the person's
      // own messages say it: what a client or another node put in the thread does not.
      const asked = ms.filter(m => m.to.startsWith("agent:"));
      // A message of this thread still unanswered for (its draft holds the request): its agent, the
      // one it goes to when sent again.
      const pending = this.draftMap.get("thread:" + thread)?.sending?.task?.to as string | undefined;
      const to = this.chosen.get(thread) ?? pending ?? (asked.findLast(ownAsk) ?? asked[0])?.to;
      if (to) this.target = to;
      this.loadOptions(this.target);
    } catch (e) { this.error = errText(e); }
  }

  watch(m: Msg) {
    if (!m.to.startsWith("agent:")) return;
    const t = (this.turns[m.id] ??= this.kept.get(m.id) ?? new Turn());
    if (final(m.state)) this.readEvents(m.id, t);
    else this.follow(m.id, t, 0);
  }

  /** A finished message's events, page after page (the node gives a page at a time). */
  private async readEvents(id: string, t: Turn) {
    const gen = this.gen;
    try {
      for (;;) {
        const from = t.last;
        const evs = ((await Node.Events(id, from)) ?? []) as any as Ev[];
        if (gen !== this.gen) return;
        t.add(evs);
        this.rev++;
        if (evs.length < eventsPage || t.last <= from) return;
      }
    } catch (e) { if (gen === this.gen) this.broken = { ...this.broken, [id]: errText(e) }; }
  }

  /** A running message's events as they come; a stream that breaks is asked again from the last
   * event seen (seen ones are skipped), a few times, then shown as broken. */
  private follow(id: string, turn: Turn, tries: number) {
    if (this.unsub.has(id)) return;
    const gen = this.gen;
    const sub = nextGen();
    const since = this.followedAt.get(id) ?? Date.now(); // a stream asked again keeps its first time
    this.followedAt.set(id, since);
    if (this.followedAt.size > 500) this.followedAt.delete(this.followedAt.keys().next().value!);
    const off = on("events:" + id, (b: any) => {
      if (b.gen && b.gen !== sub) return; // another subscription's
      if (b.events?.length) {
        tries = 0;
        // The IDE beside the chat follows the agent: what a call just edited is shown there.
        const shown = editsToReveal(id, b.events as Ev[], this.revealed, Date.now(), since);
        if (this.revealed.size > 2000) this.revealed.clear();
        const to = this.msgs.find(x => x.id === id)?.to ?? "";
        if (this.view === "ide" && this.ideFollow && gen === this.gen && localFiles(to)) {
          for (const r of shown) this.revealInIDE(r, to);
        }
        turn.add(b.events as Ev[]);
        this.rev++;
        const cur = this.msgs.find(x => x.id === id);
        if (cur?.state === "queued") this.replace({ ...cur, state: "running" });
      }
      if (b.final) { this.replace(b.final, true); this.loadChats(); this.loadAgents(); }
      else if (b.error) this.lost(id, turn, off, b.error, tries, gen);
    });
    this.unsub.set(id, { off, sub });
    this.broken = without(this.broken, id);
    Node.Follow(id, turn.last, sub).then(
      // Another chat opened while it was asked: the stream the node just started is no one's.
      () => { if (this.unsub.get(id)?.sub !== sub) Node.Unfollow(id, sub); },
      e => this.lost(id, turn, off, e, tries, gen),
    );
  }

  /** Follows a message again once its stream was given up (the person asks). */
  followAgain(m: Msg) {
    this.broken = without(this.broken, m.id);
    this.watch(m);
  }

  private lost(id: string, turn: Turn, off: () => void, e: unknown, tries: number, gen: number) {
    off();
    if (this.unsub.get(id)?.off === off) this.unsub.delete(id);
    if (gen !== this.gen) return;
    if (lasting.has(errInfo(e).code) || tries + 1 >= followTries) {
      this.broken = { ...this.broken, [id]: errText(e) || t("The stream of this turn stopped") };
      return;
    }
    setTimeout(() => {
      const m = this.msgs.find(x => x.id === id);
      if (gen === this.gen && m && !final(m.state)) this.follow(id, turn, tries + 1);
    }, Math.min(30_000, 1000 * 2 ** tries));
  }

  /** A message as it is now. Final, its stream is let go: when its own last batch said so
   * (`streamed`), all of it came; when another answer did (Cancel's), the stream may still hold
   * its last batch (the app sends them a few times a second), so what it had not given is read. */
  replace(m: Msg, streamed = false) {
    const i = this.msgs.findIndex(x => x.id === m.id);
    if (i >= 0) this.msgs[i] = { ...this.msgs[i], ...m };
    else if (m.thread === this.thread) this.msgs = [...this.msgs, m];
    if (final(m.state)) {
      const f = this.unsub.get(m.id);
      if (f) {
        f.off();
        this.unsub.delete(m.id);
        const t = this.turns[m.id];
        if (!streamed && t) this.readEvents(m.id, t);
      }
      this.runningSince.delete(m.id);
    }
  }

  /** Who a message of the open chat can go to: the agents asked in it so far, then this Mac's
   * other agents (called in, one works in the chat's directory and is told what was said without
   * it). A conversation that is not a thread yet is its agent's alone (its session), and so is a
   * cloud sandbox's (the work is in the sandbox). */
  targets(): string[] {
    const out: string[] = [];
    const add = (a?: string) => { if (a?.startsWith("agent:") && !out.includes(a)) out.push(a); };
    if (!this.thread) { add(this.target); return out; }
    for (const m of this.msgs) if (ownAsk(m)) add(m.to);
    add(this.target);
    if (out.some(a => a.startsWith("agent:sb_"))) return out;
    for (const a of this.localAgents()) add(a.address);
    return out;
  }
  /** The open chat's next message goes to this agent (one of targets()). */
  setTarget(a: string): boolean {
    if (!this.targets().includes(a)) return false;
    this.target = a;
    if (this.thread) { this.chosen.set(this.thread, a); this.picked.set(this.thread, this.picks(this.thread) + 1); }
    this.loadOptions(a);
    return true;
  }
  /** The draft is, unchanged, a message already sent whole whose answer was lost (it moved with
   * its conversation into the thread made of it): sent again, it is that message as first made —
   * nothing in it is read as naming an agent. */
  sentBefore(d: ComposerDraft): boolean {
    const s = d.sending;
    // (Compared as it is sent: without the space around it.)
    return !!s && (s.typed?.trim() === d.text.trim() || (!!s.moved && s.task?.body === d.text.trim()));
  }
  /** A message that starts by naming an agent of the chat ("@codex look at this"): the agent, and
   * the message without the name. Only where there is another agent to choose: elsewhere the
   * text is the message, whole. */
  mention(text: string): { to: string; rest: string } | null {
    const all = this.targets();
    if (all.length < 2) return null;
    // An agent of another node is named with its node ("@codex@peer"): a bare name is this
    // node's, never a namesake elsewhere.
    const m = /^\s*@([^\s@]+(?:@[^\s@]+)?)(?:\s+|$)/.exec(text);
    if (!m) return null;
    // The name as written; another case only when one agent alone has it ("reviewer" and
    // "Reviewer" are two agents).
    const named = (a: string) => a.slice("agent:".length);
    const loose = all.filter(a => named(a).toLowerCase() === m[1].toLowerCase());
    const to = all.find(a => named(a) === m[1]) ?? (loose.length === 1 ? loose[0] : undefined);
    return to ? { to, rest: text.slice(m[0].length) } : null;
  }

  /** A setting chosen for an agent ("": its default). */
  setting(agent: string, k: keyof Settings): string {
    return this.settings[agent]?.[k] ?? "";
  }
  setSetting(agent: string, k: keyof Settings, v: string) {
    const cur = this.settings[agent] ?? { model: "", effort: "", mode: "" };
    this.settings = { ...this.settings, [agent]: { ...cur, [k]: v } };
  }

  /** The settings a message to this agent goes with: those chosen for it that it offers (an agent
   * of this Mac; another's options are not known). */
  settingsFor(agent: string): Partial<Settings> {
    if (!this.localAgents().some(a => a.address === agent)) return {};
    const opts = this.options[agent]?.options ?? [];
    const out: Partial<Settings> = {};
    for (const k of Object.keys(settingCats) as (keyof Settings)[]) {
      const v = this.setting(agent, k);
      const o = opts.find(o => o.category === settingCats[k]);
      if (v && o?.values.some(x => x.value === v)) out[k] = v;
    }
    return out;
  }

  // The composer's drafts, one per chat ("new": the new task's). A Map, not state: a draft is made
  // where it is first read (in a $derived), and a new task's draft moving to its thread bumps drafts.
  private draftMap = new Map<string, ComposerDraft>();
  /** Keys whose draft moved (a session's to its thread): an editor still on the old key gets it. */
  private draftAlias = new Map<string, string>();
  private drafts = $state(0);
  /** The key of the open chat's draft: its thread's, once it has one (a session or a cloud
   * conversation continued here becomes a thread), else the chat's, else the new task's. */
  draftKey(): string {
    return this.thread ? "thread:" + this.thread : this.chat?.key ?? "new";
  }

  /** A draft whose message made a thread becomes the thread's (wherever the screen is now); a
   * draft the thread has already keeps what it holds, and gets what was left of this one. */
  private moveDraft(d: ComposerDraft, to: string) {
    if (this.draftMap.get(to) === d) return;
    // What was run from this conversation goes where it goes (a new task becoming a thread, a
    // session becoming one): shown there, and stopped from there.
    this.moveShells(d, to, this.draftMap.get(to) ?? d);
    if (this.draftMap.get(d.key) === d) {
      this.draftMap.delete(d.key);
      if (d.key !== "new") this.draftAlias.set(d.key, to); // a new task's next draft is a new one
    }
    const there = this.draftMap.get(to);
    if (there && there !== d) {
      // Two texts joined are not what the person typed as one: never a command (draft.ts asMessage).
      // (One of them empty: the other's text, whole, with whose it was.)
      if (there.text && d.text) there.text = asMessage(there.text + "\n" + d.text);
      else if (d.text) there.put(d.text, d.own);
      mergeFiles(there, d); // a request given back keeps its files first
      if (!there.op.pending() && d.op.pending()) there.op = d.op; // whole: its key with its sandbox
      d.forward(there);
    } else {
      d.key = to;
      this.draftMap.set(to, d);
    }
    this.drafts++;
  }
  /** Where a new task goes as the draft says now: the place, and this Mac's agent and directory or
   * the cloud's catalogue agent and repository. */
  destNow(): string {
    const d = this.draft;
    return d.where === "cloud" ? `cloud\u0000${d.cloudAgent}\u0000${d.repo}` : `mac\u0000${d.agent}\u0000${d.cwd}`;
  }

  /** Whether a draft still describes the message sent from it to `dest`. A chat's draft always
   * does (the chat is where it goes); a new task's while its place, agent, directory or repository
   * are as they were when it was sent. Every outcome of a send and every automatic link of a draft
   * asks this before it moves the draft, keeps its sandbox or key, or changes the screen. */
  stillFor(d: ComposerDraft, dest: string | undefined): boolean {
    if (d.key !== "new" || !dest) return true;
    // A draft a new task replaced is no one's editor now: it is still the task it sent (the new
    // task has a draft and settings of its own). Only the draft being edited follows the settings.
    if (this.draftMap.get("new") !== d) return true;
    return dest === this.destNow();
  }

  /** A thread the node made of a session or a cloud sandbox continued here, that conversation's
   * chat gone from the list (the answer to its first message may have been lost): its draft is the
   * thread's. While the conversation's own chat is still listed, its draft stays its own. */
  private linkDrafts(chats: Chat[]) {
    for (const c of chats) {
      if (c.kind !== "thread" || !c.thread) continue;
      const from: string[] = [];
      if (c.session) from.push(`session:${(c.session_agent || c.agent || "").replace(/^agent:/, "")}/${c.session}`);
      if (c.agent?.startsWith("agent:sb_")) from.push("cloud:" + c.agent.slice("agent:".length)); // a sandbox's thread
      for (const key of from) {
        const d = this.draftMap.get(key);
        if (!d || d.busy || this.chats.some(x => x.key === key) || !this.stillFor(d, d.sending?.dest)) continue;
        if (d.sending) d.sending.moved = true;
        this.moveDraft(d, "thread:" + c.thread);
      }
      // A new cloud task whose sandbox was made and whose message the node took (its answer lost):
      // the thread of that sandbox is the task's, and the new task's screen becomes it — while the
      // draft still describes that task (in the cloud, the same catalogue agent and repository).
      // Once the person chose another place, agent or repository, the draft is a new task of its
      // own: it stays, and lets that sandbox go. (A session's or cloud chat's draft has no such
      // choice: where it goes is the chat itself.)
      const n = this.draftMap.get("new");
      if (n && !n.busy && n.sending && n.sandbox && n.sandbox.agent === c.agent) {
        if (!this.stillFor(n, n.sending.dest)) {
          n.forget();
          continue;
        }
        const shown = !this.chat && !this.thread;
        n.sending.moved = true;
        this.moveDraft(n, "thread:" + c.thread);
        if (shown) { this.target = c.agent ?? ""; this.openThread(c.thread); }
      }
    }
  }

  draftOf(key = this.draftKey()): ComposerDraft {
    this.drafts;
    for (let i = 0; this.draftAlias.has(key) && i < 16; i++) key = this.draftAlias.get(key)!;
    let d = this.draftMap.get(key);
    if (!d) { d = new ComposerDraft(key); this.draftMap.set(key, d); }
    return d;
  }

  /** Sends a draft: what was sent leaves it once the node has it; what was typed meanwhile stays
   * (with the chat a new task becomes). True when sent. */
  async submit(d: ComposerDraft): Promise<boolean> {
    const sent = d.text;
    // Words, or files alone (a screenshot says it): nothing at all is not a message.
    if (!d.hasContent || d.busy) return false;
    d.busy = true;
    // Where it goes is as it was when sent; files still being read (a paste, then Enter at once)
    // are part of it: waited for, not left for the next message.
    const at = this.sendAt(d), lim = at.limits, owned = sendFiles(d, lim);
    // "@codex look at this": to that agent of the chat, without the name. The draft stays as it
    // was typed until the node has the message: sent again, it is the same message to the same agent.
    // (A message already sent whole from where there was no one else to name — a session that
    // became this thread, its answer lost — is that message again, as it was first made.)
    // (Read as it was the first time, when it is that message again.)
    const named = this.sentBefore(d) ? d.sending?.named ?? null : at.thread ? this.mention(sent) : null;
    at.typed = sent; at.mention = named;
    if (named) { at.target = named.to; at.named = true; at.settings[named.to] = this.settingsFor(named.to); }
    // Sent to the agent shown: that is who this thread's messages go to until the person chooses
    // another (opened again with this one unanswered, it is sent again to the same agent).
    else if (at.thread && at.target) this.chosen.set(at.thread, at.target);
    const body = (named ? named.rest : sent).trim();
    await owned.wait;
    const { files: sentFiles, refused } = owned.files();
    owned.done();
    let ok = false;
    if (refused) {
      // Nothing goes in part (by the limits of the click, against the send's own files): the
      // draft stays as it is, and why is said.
      this.error = refused.why === "read" ? t("Could not read {name}", { name: refused.file })
        : refused.why === "count" ? t("A message takes at most {n} files", { n: lim?.max_files ?? 0 })
        : t("The files are over the node's limit of {n} together", { n: bytes(lim?.max_files_size ?? 0) });
    } else if (body || sentFiles.length) { // files only, and none of them came to be: nothing to send
      ok = await this.send(body, sentFiles.map(({ name, type, data }) => ({ name, type, data })), d, { text: sent, files: sentFiles }, at);
    }
    d.busy = false;
    if (!ok) {
      // Not sent: all of it comes back to the draft, files by identity (one only the send had,
      // read when the composer was full, too). Over the composer's limits with what was attached
      // since, the draft says so; the person removes something, nothing is dropped.
      giveBack(d, refused ? owned.all() : sentFiles);
      if (this.limits && d.files.some((f, i) => overLimits(d.files.slice(0, i), f, this.limits))) {
        this.error = [this.error, t("The draft is over the node's limits: remove a file to send it")].filter(Boolean).join("\n");
      }
    }
    // Not sent, and a new task was started meanwhile (it has its own draft): what did not go is
    // put back into the new task's, not lost with the draft no screen shows.
    if (!ok && ![...this.draftMap.values()].includes(d)) {
      // The text comes back into the new task's draft: its key and sandbox go with it only if that
      // task goes where this one went.
      const dest = d.op.dest();
      if (dest && dest !== this.destNow()) d.forget();
      this.moveDraft(d, "new");
    }
    return ok;
  }

  /** Sends a message: true once the node has it, false if not (said in error; the draft keeps the
   * text to send again). The chat it was sent from gets it, whichever is open by then. */
  async send(body: string, files: { name: string; type: string; data: string }[], d = this.draftOf(),
    sent?: { text: string; files: Attachment[] }, at: ReturnType<App["sendAt"]> & { own?: { key: string; what?: string } } = this.sendAt(d)): Promise<boolean> {
    // What the message is for, as it was when sent: the screen may change while it goes.
    const { chat, thread, draft, epoch, dest } = at;
    // The draft is a thread's already (its conversation became one, the answer lost): what is
    // sent from it goes on in that thread, not to a new one.
    const into = !thread && at.key.startsWith("thread:") ? at.key.slice("thread:".length) : "";
    let to = at.target;
    try {
      let task: any = { body, files };
      if (at.limits && new TextEncoder().encode(body).length > at.limits.max_body) {
        this.error = t("The text is over the node's limit of {n}", { n: bytes(at.limits.max_body) });
        return false;
      }
      if (!chat && !thread) {
        // A new task: here or in the cloud.
        if (draft.where === "cloud") {
          if (!draft.cloudAgent) { this.error = t("Choose an agent of the cloud's catalogue"); return false; }
          to = await this.sandboxFor(d, draft, body, dest);
        } else {
          to = draft.agent;
          task.cwd = draft.cwd;
        }
      } else if (into) {
        task.thread = into;
      } else if (chat?.kind === "session" && !thread) {
        task.session = chat.session; // the conversation continues where it was
      } else if (thread) {
        task.thread = thread;
      }
      if (!to) { this.error = t("Choose an agent"); return false; }
      // The settings chosen when it was sent (a model picked while its file was read is the next one's).
      Object.assign(task, { to }, at.settings[to] ?? {}); // none taken: a sandbox (no settings of this Mac's)
      // The same message is all of it the same (files' bytes and types, settings): only then the same key.
      let what = JSON.stringify(task);
      const { to: _to, thread: _th, session: _se, cwd: _cwd, ...rest } = task;
      const content = JSON.stringify(rest);
      if (d.epoch !== epoch) return false; // a new task meanwhile: this one is not it
      // Its draft moved to the thread the node made of it (its answer lost): the same message is
      // the request as it was first made, with its key — the node gives back what it has.
      // Unless the person since chose another agent for it (the chip, "@name"): then it is a
      // message to that one, in the thread, with a key of its own.
      const other = (at.named || this.picks(thread || into) > 0) && d.sending?.task?.to !== to;
      // A request of its own (a command's run): the same request has the key it had first, whatever
      // was sent from the draft between its tries — the draft's own message being sent is not touched.
      const own = at.own;
      if (own) {
        if (own.what !== undefined && own.what !== what) own.key = newId();
        own.what = what;
        task.idem = own.key;
      } else {
      if (d.sending?.moved && d.sending.content === content && !other) {
        task = { ...d.sending.task };
        what = d.sending.what;
        to = task.to; // the agent it went to, shown as such once it is acknowledged
      }
      if (d.sending?.what !== what) d.sending = { what, key: newId(), content, task: { ...task }, dest, typed: at.typed, named: at.mention };
      // The same request from text typed a little differently (a space gone): its key stays, and
      // this text is what the next unchanged retry is.
      else if (!d.sending.moved || at.typed !== undefined) { d.sending.typed = at.typed; d.sending.named = at.mention; }
      task.idem = d.sending.key;
      }
      const key = task.idem;
      const m = (await Node.SendTask(task)) as any as Msg;
      if (own ? !d.sending : d.sending?.key === key) d.forget();
      // The conversation it was sent from is still the one open (not the screen's generation: a
      // chat left and opened again is still it).
      // The draft may have been edited into another task while it went (another place, agent,
      // repository): then it stays the new task's, and the screen stays where it is.
      const same = this.stillFor(d, dest);
      const here = !this.thread && (chat ? this.chat?.key === chat.key : !this.chat && this.draftMap.get("new") === d && same);
      // What was sent leaves the draft, what was typed meanwhile stays; the draft is the thread's now.
      // A draft edited into another task keeps all it holds: it is that task, sent text and all.
      if (sent && same) {
        // (Only when something of it went: text typed since, whole, stays as typed.)
        const left = afterSent(d.text, sent.text);
        if (left !== d.text) d.text = asMessage(left); // a remainder the app made: a message
        // Exactly the attachments it sent, by identity: the same file attached again meanwhile stays.
        const gone = new Set(sent.files.map(f => f.rid));
        d.files = d.files.filter(f => !gone.has(f.rid));
      }
      // A request of its own (a command's run, an approval) moves the draft too (a session's to the
      // thread the node made of it); a message of the draft's own still waiting for its answer goes
      // with it as the request it was (moved: tried again, it is that request, with its key).
      if (same) {
        // (Only while it still goes where it went: a draft set to go elsewhere since is a new
        // message there, and the old request is let go.)
        if (own && d.sending && d.key !== "thread:" + m.thread) {
          if (this.stillFor(d, d.sending.dest)) d.sending.moved = true;
          else d.sending = null;
        }
        this.moveDraft(d, "thread:" + m.thread);
      }
      else d.forget();
      if (here) {
        this.thread = m.thread;
        this.target = to;
        if (thread) this.chosen.set(m.thread, to);
        // A thread that was there before this message (the draft had moved to it): its earlier
        // turns are shown and followed too, not just this one.
        if (into) await this.openThread(m.thread);
      }
      // Who it went to answers next in its thread (an agent named in it, "@codex …"), open or
      // not by now, unless the person chose another while it went.
      if (thread && thread === m.thread && to && this.picks(thread) === at.picks) this.chosen.set(thread, to);
      // Shown wherever its thread is open, now (if it is opened later, the node's list has it).
      if (this.thread === m.thread) {
        // Sent from this thread to an agent named in it ("@codex …"): that one answers next too.
        // Unless the person chose another while it went.
        if (thread === m.thread && to && this.picks(thread) === at.picks) this.target = to;
        // Sent again after its answer was lost, the node gives the message it has: one, not two.
        if (this.msgs.some(x => x.id === m.id)) this.replace(m);
        else this.msgs = [...this.msgs, m];
        this.focus = m.id;
        this.watch(m);
      }
      // The conversation keeps its folder as it becomes a thread.
      if (!thread && chat?.folder) await Node.MoveChat("thread:" + m.thread, chat.folder).catch(() => {});
      this.loadChats();
      return true;
    } catch (e) { this.error = errText(e); return false; }
  }

  /** What a message is for, taken when it is sent: the chat, thread and draft of then. */
  private sendAt(d: ComposerDraft) {
    // The settings chosen then, for each agent it can go to: the new task's agent of this Mac, or
    // the chat's (a cloud task's sandbox is known later, and has no settings of this Mac's).
    return {
      chat: this.chat, thread: this.thread, draft: { ...this.draft }, epoch: d.epoch, target: this.target, named: false, picks: this.picks(this.thread),
      typed: undefined as string | undefined, mention: null as { to: string; rest: string } | null,
      key: d.key, limits: this.limits, // the draft's chat, and the node's limits, as they were
      dest: d.key === "new" ? this.destNow() : "", // where this new task goes, as it was sent
      settings: Object.fromEntries([this.draft.agent, this.target].filter(Boolean).map(a => [a, this.settingsFor(a)])) as Record<string, Partial<Settings>>,
    };
  }

  private async sandboxFor(d: ComposerDraft, draft: Draft, body: string, what: string): Promise<string> {
    if (d.sandbox?.for === what) return d.sandbox.agent;
    const epoch = d.epoch;
    // Its request is frozen at the first try and kept with where it goes: the answer lost, the
    // retry is that request again, and gets the sandbox made then (a second is a second machine).
    const r = d.op.sandboxFor(what, () => ({ agent: draft.cloudAgent, repo: draft.repo, name: body.split("\n")[0].slice(0, 40) }));
    const sb: any = await Node.CreateCloudTask(r.agent, r.repo, r.name, r.idem);
    if (d.epoch === epoch) d.sandbox = { for: what, agent: sb.agent };
    return sb.agent;
  }

  /** A local chat sent on to the cloud: the cloud chat it goes on in. Each chat's unfinished
   * handoff is kept here (not in the form, which is made anew), its request frozen with its key at
   * the first try, until an answer comes. Asked again with the form as it was (restored from it,
   * pendingHandoff), the frozen request goes whole, and the node gives the sandbox and message of
   * the first. Only another cloud agent or note, chosen by the person, is another handoff. */
  private handoffs = new Map<string, HandoffReq & { idem: string }>();
  pendingHandoff(c: Chat | null): HandoffReq | undefined {
    return c ? this.handoffs.get(handoffFrom(c.kind === "thread" ? c.thread ?? "" : "", c.agent ?? "", c.session ?? "")) : undefined;
  }
  async handoff(req: HandoffReq): Promise<Chat> {
    const from = handoffFrom(req.thread, req.agent, req.session);
    let r = this.handoffs.get(from);
    if (!r || r.cloud_agent !== req.cloud_agent || r.note !== req.note) {
      r = { ...req, idem: newId() };
      this.handoffs.set(from, r);
    }
    const res: any = await Node.Handoff({ ...r } as any);
    if (this.handoffs.get(from) === r) this.handoffs.delete(from);
    await this.loadChats();
    return this.chats.find(x => x.key === res.chat.key) ?? res.chat;
  }

  async answer(msg: string, req: string, option: string) {
    try { await Node.Answer(msg, req, option); } catch (e) { this.error = errText(e); }
  }

  /** The open chat's turns that run now. */
  runningHere() {
    return this.msgs.filter(m => m.state === "running");
  }
  /** Stops what runs in the open chat (what waits in the queue goes on after). */
  async stopHere() {
    await Promise.all(this.runningHere().map(m => this.cancel(m.id)));
  }

  async cancel(id: string) {
    try { this.replace((await Node.Cancel(id)) as any); } catch (e) { this.error = errText(e); }
  }

  async loadPlaybooks() {
    try { this.playbooks = ((await Node.Playbooks()) ?? []) as any; } catch { this.playbooks = []; }
  }

  async renameChat(chat: string, title: string) {
    const c = this.chats.find(x => x.key === chat);
    if (c && title.trim()) c.title = title.trim();
    try { await Node.SetChatTitle(chat, title); await this.loadChats(); } catch (e) { this.error = errText(e); }
  }

  /** Forks the open chat's agent session into a new chat (the conversation so far, to go on apart). */
  async forkChat() {
    const c = this.chat;
    // A thread's session is the agent's that runs it (its directory looked up by the node).
    const agent = c?.session_agent || c?.agent || this.target;
    if (!c?.session || !agent || c.kind === "cloud") return;
    try {
      // The directory: a session chat's own; a thread's when the session is its first agent's (whose
      // directory it is), else looked up by the node.
      const dir = c.kind === "session" || agent === c.agent ? c.cwd ?? "" : "";
      const sid = await Node.ForkSession(agent, c.session, dir);
      const name = agent.replace(/^agent:/, "");
      const key = `session:${name}/${sid}`;
      await Node.SetChatTitle(key, "Fork: " + (c.title || "chat").slice(0, 80)).catch(() => {});
      await this.loadChats();
      const fork = this.chats.find(x => x.key === key) ??
        ({ key, kind: "session", agent, session: sid, cwd: c.cwd, title: "Fork: " + c.title, updated: new Date().toISOString() } as any as Chat);
      await this.open(fork);
    } catch (e) { this.error = errText(e); }
  }

  /** Opens a chat by its thread (the board's cards, the palette). */
  openKey(key: string) {
    const c = this.chats.find(x => x.key === key);
    if (c) this.open(c);
  }

  // Folders.
  async newFolder(name: string) {
    try { await Node.CreateFolder(name); await this.loadChats(); } catch (e) { this.error = errText(e); }
  }
  async renameFolder(id: string, name: string) {
    try { await Node.RenameFolder(id, name); await this.loadChats(); } catch (e) { this.error = errText(e); }
  }
  async deleteFolder(id: string) {
    try { await Node.DeleteFolder(id); await this.loadChats(); } catch (e) { this.error = errText(e); }
  }
  async moveChat(chat: string, folder: string) {
    const c = this.chats.find(x => x.key === chat);
    if (c) c.folder = folder || undefined; // at once; the list follows
    try { await Node.MoveChat(chat, folder); await this.loadChats(); } catch (e) { this.error = errText(e); }
  }

  /** The preview: what its page did (problems, its address), kept across tabs. */
  preview = $state<{ events: PreviewEvent[]; url: string; title: string; loaded: boolean; pending: string; cleared: boolean; clearedAt: number; clearedUrl: string; loadAt: number }>({ events: [], url: "", title: "", loaded: false, pending: "", cleared: false, clearedAt: 0, clearedUrl: "", loadAt: 0 });
  /** A page of this Mac (a dev server) opened in the app's preview, not the system's browser. */
  openInPreview(url: string) {
    this.preview.pending = url;
    this.preview.loaded = true;
    if (this.view !== "chat") this.view = "chat";
    this.openTab("preview");
  }
  /** The error shown now (App shows it; the preview hides under it — a native view would cover it). */
  toast = $state("");

  /** Files to attach to the next message (the preview's problems): the composer takes them. */
  pendingFiles = $state<{ name: string; type: string; size: number; data: string }[]>([]);

  /** The artifact shown, and those opened in this chat. */
  artifact = $state<ArtifactRef | null>(null);
  openedArtifacts = $state<ArtifactRef[]>([]);
  openArtifact(ref: ArtifactRef) {
    // An attachment of the open chat: its relative links lead from the chat's directory, whichever
    // place opened it (a message, the panel).
    if (ref.msg && !ref.base && this.msgs.some(m => m.id === ref.msg)) ref = { ...ref, base: this.chatCwd() };
    const a = normalizeRef(ref, this.home);
    const known = this.openedArtifacts.find(x => sameRef(x, a));
    if (!known) this.openedArtifacts = [...this.openedArtifacts, a];
    // A reference of its own each time: opened again, the file is read again (changed since, or
    // its read failed); the list keeps one.
    this.artifact = { ...(known ?? a) };
    if (this.view !== "chat") this.view = "chat";
    this.openTab("artifacts");
  }
  /** The preview's problems cleared: the page is not fixed by it (a reload shows them again). */
  clearPreview() {
    const p = this.preview;
    p.events = []; p.cleared = true; p.clearedAt = Date.now(); p.clearedUrl = p.url;
  }
  /** The preview's page loaded again (fresh: its problems listed anew). */
  previewReload(fresh = false) {
    if (fresh) this.preview.events = [];
    this.preview.loadAt = Date.now();
    Node.PreviewReload().catch(e => (this.error = errText(e)));
  }
  previewBack() {
    this.preview.loadAt = Date.now();
    Node.PreviewBack().catch(e => (this.error = errText(e)));
  }
  notePreview(e: PreviewEvent) {
    // A page loaded that was asked for after the list was cleared (a reload, another address): what it
    // shows from now on is the truth. A load already under way when it was cleared changes nothing.
    if (e.kind === "nav") {
      if (e.url) { this.preview.url = e.url; this.preview.title = e.title ?? ""; }
      // (or another page than the one cleared: a link followed in it, Back)
      if (this.preview.cleared && !this.preview.clearedUrl && e.url && this.preview.loadAt <= this.preview.clearedAt) {
        this.preview.clearedUrl = e.url; // cleared during the first load: that page is the one cleared
      } else if (this.preview.loadAt > this.preview.clearedAt || (e.url && this.preview.clearedUrl && e.url !== this.preview.clearedUrl)) {
        this.preview.cleared = false;
      }
      return;
    }
    this.preview.cleared = false;
    this.preview.events = [...this.preview.events.slice(-299), e];
  }

  /** The size of everything, as a factor (the app's zoom): 0.85 to 1.5. */
  textSize = $state(1);
  static sizes = [0.85, 0.92, 1, 1.1, 1.2, 1.35, 1.5];
  setTextSize(z: number) {
    this.textSize = Math.min(1.5, Math.max(0.85, z));
    (document.documentElement.style as any).zoom = String(this.textSize);
    try { localStorage.setItem("text-size", String(this.textSize)); } catch {}
  }
  stepTextSize(dir: 1 | -1) {
    const s = App.sizes;
    const i = s.findIndex(v => v >= this.textSize - 0.001);
    this.setTextSize(s[Math.min(s.length - 1, Math.max(0, (i < 0 ? s.length - 1 : i) + dir))]);
  }

  setTheme(t: "light" | "dark" | "system") {
    this.theme = t;
    try { localStorage.setItem("theme", t); } catch {}
    applyTheme(t, true);
  }

  /** The agent of the focused message, when it is of this node (its directory is the panel's). */
  focusAgent(): string {
    const m = this.msgs.find(x => x.id === this.focus) ?? this.msgs[this.msgs.length - 1];
    const to = m?.to ?? this.target;
    return to?.startsWith("agent:") && !to.includes("@") && !to.startsWith("agent:sb_") ? to : "";
  }

  /** The directory of the open chat (its task's, or its session's). */
  chatCwd(): string {
    const m = this.msgs[0];
    return m?.meta?.acp_cwd || m?.meta?.acp_session_cwd || this.chat?.cwd || "";
  }
}

/** Which chat a handoff is of: its thread, or its session. */
/** A message the person of this node sent an agent (not what an agent asked another, nor what a
 * client or another node put in the thread). */
function ownAsk(m: Msg): boolean {
  return !m.depth && m.from.startsWith("user:") && !m.from.includes("@") && m.to.startsWith("agent:");
}

function handoffFrom(thread: string, agent: string, session: string) {
  return thread ? "thread:" + thread : `session:${agent}/${session}`;
}

export type HandoffReq = { thread: string; agent: string; session: string; cwd: string; cloud_agent: string; note: string };

/** A replayed conversation split at its user's messages. */
const stage: Record<string, number> = { queued: 0, running: 1, done: 2, failed: 2, cancelled: 2, expired: 2 };

/** A thread's messages as loaded, with those the screen already has: one per id, the later of the
 * two (by updated_at, then by state: a finished one is past a running one), in the loaded order
 * and then those the load did not have yet. */
/** A subscription's generation: rising, also across reloads of the window (from the clock). */
let lastGen = 0;
function nextGen(): number {
  lastGen = Math.max(lastGen + 1, Date.now() * 1000);
  return lastGen;
}

export function mergeMsgs(loaded: Msg[], shown: Msg[]): Msg[] {
  const byId = new Map(shown.map(m => [m.id, m]));
  const later = (a: Msg, b: Msg) => {
    const ta = Date.parse(a.updated_at) || 0, tb = Date.parse(b.updated_at) || 0;
    if (ta !== tb) return ta > tb ? a : b;
    return (stage[a.state] ?? 0) >= (stage[b.state] ?? 0) ? a : b;
  };
  const out = loaded.map(m => { const s = byId.get(m.id); return s ? later(m, s) : m; });
  const have = new Set(loaded.map(m => m.id));
  for (const m of shown) if (!have.has(m.id)) out.push(m);
  return out;
}

function without<T>(o: Record<string, T>, k: string): Record<string, T> {
  if (!(k in o)) return o;
  const { [k]: _, ...rest } = o;
  return rest;
}

function segments(evs: Ev[]): Segment[] {
  const out: Segment[] = [];
  let cur: Segment | null = null;
  for (const e of evs) {
    if (e.kind === "user") {
      let text = "";
      try { text = JSON.parse(e.data)?.text ?? ""; } catch {}
      if (cur && !cur.turn.blocks.length) { cur.user += text; continue; }
      cur = { user: text, turn: new Turn() };
      out.push(cur);
      continue;
    }
    if (!cur) { cur = { user: "", turn: new Turn() }; out.push(cur); }
    cur.turn.add([{ ...e, seq: cur.turn.last + 1 }]);
  }
  // A prompt acpost sent itself: what the person wrote, not what the node put before it.
  for (const s of out) s.user = ownBody(s.user);
  return out;
}

export function applyTheme(t: string, animate = false) {
  const dark = t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  const next = dark ? "dark" : "light", root = document.documentElement;
  if (root.dataset.theme === next) return;
  const set = () => { root.dataset.theme = next; };
  // A change the person made comes in as a circle from the middle of the window that grows until
  // the new colours cover it all; at start-up, with reduced motion or without view transitions it is instant.
  const vt = (document as any).startViewTransition;
  if (!animate || !vt || matchMedia("(prefers-reduced-motion: reduce)").matches) return set();
  const x = innerWidth / 2, y = innerHeight / 2, r = Math.hypot(x, y);
  vt.call(document, set).ready.then(() => root.animate(
    { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
    { duration: 550, easing: "cubic-bezier(.4,0,.2,1)", pseudoElement: "::view-transition-new(root)" },
  )).catch(() => {});
}

export const app = new App();
