/**
 * App root: owns the bridge, daemon client and every store, routes daemon
 * events into stores (`handleEvent`) and exposes user actions. UI components
 * receive the App through context (src/ui/context.ts) and never talk to the
 * bridge or daemon directly except through these actions.
 */
import { dlog } from "../util/debug";
import { newConversationId, uuid } from "../util/id";
import { batch, computed, effect, signal, type ReadonlySignal } from "@preact/signals";
import type { Bridge, Hello, NotificationTap, SSHState } from "../bridge/types";
import { PUSH_SHELL } from "../bridge/types";
import { ConnectionLostError, DaemonClient, DaemonError, RequestTimeoutError, type ConnectedContext } from "../daemon/client";
import type {
  ConversationCreatedEvent,
  ConversationLoadedEvent,
  ConversationSummary,
  Event,
  ImageAttachment,
  MessageQuote,
  QueueTiming,
  ToolOutputsLoadedEvent,
} from "../daemon/types";
import { AttachmentStore, ATTACH_ERRORS, MAX_ATTACHMENTS, MAX_MESSAGE_BYTES, fromImageAttachments, resolveText, submissionBytes, toImageAttachments, uploadBytes, type ComposerAttachment, type VoiceItem } from "./attachments";
import { DaemonInfoStore, type DaemonInfoSnapshot } from "./daemon-info";
import { DraftStore, newDraftId, storageId, type DraftLoadState, type RestoredPrompt } from "./drafts";
import { ImageStore } from "./images";
import { FAILED_IMAGES_PREFIX, FAILED_SENDS_KEY, keySegment, Persist } from "./persist";
import { ScratchpadStore } from "./scratchpad";
import { QueueOps } from "./queue-ops";
import { hasReceipt, messageKey, someReceipt } from "./receipts";
import { SettingsStore } from "./settings";
import { SidebarStore, type FolderActivity } from "./sidebar";
import { packRows } from "../daemon/sidebar-cache";
import { SidebarActions } from "./sidebar-actions";
import { matchesDirectEcho, TRANSCRIPT_EVENTS } from "./transcript/reducer";
import { PREFETCH_SCREEN_BYTES, bottomScreenRefs, hasElided, refsFromView } from "./transcript/elided";
import { ElidedLoader } from "./elided-loader";
import { Transcripts } from "./transcripts";
import { TurnOps, TURN_TEXT } from "./turns";
import { UiStore, type Page, type UiSnapshot } from "./ui";
import { UpdatesStore } from "./updates";
import { VoiceStore } from "./voice";
import { voiceClips, VoiceNotes } from "./voice-notes";
import { Ops } from "./ops";
import { notificationChat } from "./ops/notify";
import { applyTheme } from "../theme/apply";
import "../commands/builtin";
import { submitPrompt, type Delivery, type SubmitOptions } from "../commands/submit";
import { ComposerStore } from "./composer";
import { connectionView, type ConnectionView } from "./connection";
import { GenerationStore, type DraftConfig } from "./generation";
import { PathCompletionStore } from "./paths";
import { Prewarmer } from "./prewarm";
import { loadHighlight, loadKatex } from "../markdown/lazy";
import { ChatRecovery, daemonScope, type HeldAttempt } from "./chat-recovery";
import { chatQuoteOf } from "./chat-reply";
import type { Msg } from "./transcript/model";
import { currentView, flagsForView, isFoldedView, offersChat, type TranscriptView, type ViewFlags } from "./view";
import { reportResume, reportSend, startup } from "./ops/startup";
import { startPresence, type PresenceTracker } from "./presence";
import { HOME_AFTER_MS, HomeStore } from "./home";

/** The Chat bubble for a refused send or a send still awaiting proof of delivery. */
export interface FailedSend {
  id: string;
  convId: string;
  /** When he sent it: its bubble stays there in the chat (F8). */
  at: number;
  text: string;
  images?: ImageAttachment[];
  /** Local photo record. Older bubbles only saved their caption. */
  photoId?: string;
  /** A refused wait can retire its backup once this index and its photos are durable. */
  heldId?: string;
  reason: string;
  /** The text went back into the (empty) composer. */
  restored: boolean;
  /** Connection failure or timeout. A later receipt can resolve the uncertainty. */
  unconfirmed?: "direct" | "queue" | "legacy";
  restoredFiles?: string[];
  /** The chat message it replied to. */
  replyTo?: MessageQuote;
}

type SavedPhotos = Pick<FailedSend, "convId" | "id" | "at"> & { images: ImageAttachment[] };

function photoKey(id: string): string {
  return FAILED_IMAGES_PREFIX + keySegment(id);
}

const RESEND_AFTER_TIMEOUT_MS = 10_000;
/** iOS takes back the time it gives an app that was left after about 25 s. */
const AWAY_MS = 20_000;

function uncertainDelivery(err: unknown): boolean {
  return err instanceof ConnectionLostError || err instanceof RequestTimeoutError;
}

const OLDER_PAGE_TURNS = 15;
/** A protected store may remain unreadable for a whole session. */
const EARLY_RECEIPT_LIMIT = 8192;
/** One recoverable Chat submission, retained until its receipt or refusal. */
export interface ChatSubmission {
  /** While creation is unconfirmed, recovery belongs to the originating new-chat draft. */
  creation?: { draftId: string; firstId: string };
  scope: string;
  order: number;
  id: string;
  convId: string;
  at: number;
  text: string;
  images?: ImageAttachment[];
  origin: SendOrigin;
  /** The chat message it replies to. */
  replyTo?: MessageQuote;
  /** He sent it and nothing stands in its way but the link: a later page may send it. */
  resume?: true;
}

/** Waiting to go: made offline or signed out (F9, F19), or written without an answer. */
export interface HeldSend extends ChatSubmission {
  waitingFor: "link" | "sign-in";
  /** Written before and never answered. The daemon takes one identity once, so it goes again unchanged. */
  attempt?: HeldAttempt;
  epoch?: string;
  /** No answer on a channel that still looks fine: not again on it before `until`. */
  rest?: { on: number; until: number };
}

interface ProtectedChat extends ChatSubmission {
  attempt: HeldAttempt;
  epoch?: string;
  /** A ready send paints immediately, then checks this connection after saving. */
  readyOn?: number;
  /** Already protected ahead of a settings request. */
  prepared?: HeldSend;
}

interface FollowUp {
  id: string;
  text: string;
  attachments: readonly ComposerAttachment[];
  resolve: (confirmed: boolean) => void;
}

const INITIAL_BACKFILL_TURNS = 10;

/** The history viewport in terminal cells, as the daemon sizes windows (load_conversation viewport). */
function historyViewport(): { rows: number; cols: number } {
  return {
    rows: Math.max(20, Math.round((globalThis.innerHeight || 844) / 22)),
    cols: Math.max(30, Math.round((globalThis.innerWidth || 390) / 8.6)),
  };
}

/** Which draft a send came from, and the text to put back if it fails. */
export interface SendOrigin {
  draftId?: string;
  restoreText?: string;
  /** Original files for recovery if a held send is later refused. */
  restoreAttachments?: readonly ComposerAttachment[];
  /** Sent from the chat view: shown as delivered at once; a refusal stays on its bubble. */
  fromChat?: boolean;
  /** A cancelled selection, even with the reply bar empty again, supersedes this target. */
  replyVersion?: number;
  /** The payload and exact identity for this attempt at native handoff. */
  protectedChat?: ProtectedChat;
  /** Reuse the protected file made while a new chat was being created. */
  creationCopy?: string;
  /** The message is in protected storage: its source recording can go. */
  onKept?: () => void;
}

/**
 * The sidebar's first-paint cache. v1 held every row (MBs, read before first
 * paint); v2 holds the rows shown at once plus folder totals, and the whole
 * list lives in SIDEBAR_ROWS_KEY (the digest-sync copy), loaded after paint.
 */
interface SidebarCache {
  v: 1 | 2;
  savedAt: number;
  conversations: ConversationSummary[];
  folders: import("../daemon/types").FolderSummary[];
  folderActivity?: [string, FolderActivity][];
}

const SIDEBAR_ROWS_KEY = "cache/sidebar-rows";

export class App {
  readonly persist: Persist;
  readonly client: DaemonClient;
  readonly sidebar = new SidebarStore();
  /** Sidebar mutations, multi-select, undo snackbar (state/sidebar-actions.ts). */
  readonly sidebarActions: SidebarActions = new SidebarActions(this);
  readonly daemon = new DaemonInfoStore();
  readonly settings: SettingsStore;
  readonly drafts: DraftStore;
  readonly ui: UiStore;
  readonly transcripts: Transcripts;
  /** Work that folded history pages left out, fetched before it shows (state/elided-loader.ts). */
  readonly elided: ElidedLoader;
  readonly images: ImageStore;
  readonly updates: UpdatesStore;
  /** Model/effort/speed of chats and drafts, daemon defaults (§13). */
  readonly generation: GenerationStore;
  /** Composer errors, draft notices, in-flight submissions (§9). */
  readonly composer = new ComposerStore();
  /** Remote path completion cache (list_path_directory). */
  readonly paths: PathCompletionStore;
  /** OpenAI transport prewarm while composing (PAR-195). */
  readonly prewarm = new Prewarmer((convId, draft) => { this.client.send({ type: "prewarm_conversation", convId, ...(draft ? { draft: true } : {}) }); });
  /** Composer attachments per draft (state/attachments.ts). */
  readonly attachments: AttachmentStore;
  /** Voice recording + transcription (state/voice.ts). */
  readonly voice: VoiceStore;
  readonly voiceNotes: VoiceNotes = new VoiceNotes(this);
  /** Queue mutations (state/queue-ops.ts). */
  readonly queueOps: QueueOps;
  /** Stop, rewind, replay, compact, trim (state/turns.ts). */
  readonly turns: TurnOps;
  /** Accounts/usage, goals/Chrono/tasks/BTW, notifications, diagnostics (src/state/ops). */
  readonly ops: Ops;
  /** Scratchpad contents by hash and open cards (state/scratchpad.ts). */
  readonly scratchpads: ScratchpadStore;
  readonly ssh: ReadonlySignal<SSHState | null>;
  /** SSH + daemon state in the app's one wording (state/connection.ts). */
  readonly connection: ReadonlySignal<ConnectionView>;
  readonly appState;
  private started = false;
  readonly identity = signal<{ publicKey: string; fingerprint: string } | null>(null);
  /** Last time the user typed into a composer (ms). */
  lastTypedAt = 0;
  /** Chat-view sends the daemon refused (their bubbles stay, marked), newest last. */
  readonly failedSends = signal<readonly FailedSend[]>([]);
  private readonly failedStorage = {
    loadState: signal<DraftLoadState>("loading"),
    load: () => this.loadFailedSends(),
  };
  private readonly readingFailedPhotos = signal(true);
  private readonly deferredClears = new Set<string>();
  private deferredFailures = false;
  /** The reconnect page can beat the protected draft read at startup. */
  private readonly earlyReceipts = new WeakSet<FailedSend>();
  private readonly earlyMessageKeys = new Set<string>();
  private readonly restoredReplies = new WeakMap<RestoredPrompt, { quote: MessageQuote; selected: boolean }>();
  /** Chat sends made while the link is down: held as `sending…` bubbles, sent once it's back (F9). */
  readonly chatRecovery = new ChatRecovery(this);
  private readonly waitingSends = signal<readonly HeldSend[]>([]);
  /** A connection or sign-in can return while the first copy is being saved. */
  private readonly savingHolds = new Set<HeldSend>();
  private readonly preparingChats = signal<readonly (HeldSend & { done: Promise<void> })[]>([]);
  readonly heldSends = computed(() => {
    const scope = this.chatRecovery.scope();
    return [...this.waitingSends.value, ...this.preparingChats.value].filter(send => send.scope === scope);
  });
  /** Sends from an optimistic new chat wait for its creation receipt. */
  private readonly creating = new Map<string, {
    first: ChatSubmission; watch: ReturnType<ChatRecovery["watchCreation"]>; waiting: FollowUp[];
  }>();
  /** His next chat message's reply target, per conversation (`↩ Replying: …` above the composer). */
  readonly chatReplies = signal<ReadonlyMap<string, MessageQuote>>(new Map());
  private readonly replyVersions = new Map<string, number>();
  private heldWatch: (() => void) | null = null;
  private readonly blockedHolds = signal<ReadonlySet<string>>(new Set());
  /** Whether the owner is at this phone, for the daemon's phone push (state/presence.ts). */
  presence: PresenceTracker | null = null;
  private readonly disposers: (() => void)[] = [];
  private pendingLaunch?: { navigation: number; open: () => void; tap?: NotificationTap };
  private launchChat?: { id: string; ownerChat: boolean };
  private cancelOfflineOpen?: () => void;
  /** Which chat the app opens in after a while away. */
  readonly home = new HomeStore(() => this.settings.value.value.opensTo, () => this.sidebar.conversations.value);
  /** When he left the app: taken by the next goHome(). */
  private leftAt = 0;

  constructor(readonly bridge: Bridge) {
    // A bundle can boot in the background, or change state while storage loads.
    this.appState = signal(bridge.hello.appState);
    this.disposers.push(bridge.on("app.state", (e) => this.onAppState(e.state)));
    this.persist = new Persist(bridge, () => this.appState.peek() === "background");
    this.client = new DaemonClient(bridge, {
      shellWakesLink: bridge.hello.shell.build >= PUSH_SHELL,
      log: (level, message, data) => {
        dlog(`[client:${level}] ${message}`, data ?? "");
        if (level !== "debug") bridge.send("shell.log", { level, message, ...(data !== undefined ? { data } : {}) });
      },
    });
    this.ssh = this.client.ssh;
    this.settings = new SettingsStore(this.persist);
    this.drafts = new DraftStore(this.persist);
    this.ui = new UiStore(this.persist, () => [...this.sidebar.expanded.value], () => this.home.wrote.value);
    this.transcripts = new Transcripts(this.persist);
    this.elided = new ElidedLoader(this.client, this.transcripts);
    this.images = new ImageStore(this.client);
    this.generation = new GenerationStore(this.persist, this.daemon, this.client, () => this.sidebar.conversations.value, (id) => {
      const s = this.transcripts.peek(id)?.current;
      return s ? { provider: s.provider, model: s.model, effort: s.effort, fastMode: s.fastMode } : null;
    });
    this.generation.onSummaryPatch = (id, patch) => this.sidebar.patch(id, patch);
    this.paths = new PathCompletionStore(this.client);
    this.attachments = new AttachmentStore(bridge, this.persist);
    this.voice = new VoiceStore(this);
    this.queueOps = new QueueOps(this);
    this.turns = new TurnOps(this);
    this.updates = new UpdatesStore(bridge, {
      isIdle: () => this.isIdle(),
      isSafe: () => this.safeToReload() && Date.now() - this.lastTypedAt > 2500,
      flush: () => this.flush(),
      checkSaved: (automatic) => {
        const blocker = this.reloadBlocker() ?? (this.persist.hasPendingDrafts ? "Waiting for draft changes to save." : null);
        if (!blocker) return;
        if (!automatic) this.ui.toast(blocker, "warning");
        throw new Error(blocker);
      },
    });
    this.ops = new Ops(this);
    this.scratchpads = new ScratchpadStore(this.persist);
    this.client.capabilityExtras = () => {
      const open = this.ui.openConvId.peek();
      return {
        scratchpadHashes: this.scratchpads.hashes(),
        sidebarView: {
          folderView: "tree", currentFolderId: null, expandedFolderIds: [...this.sidebar.expanded.peek()],
          scrollOffset: 0, rows: Math.ceil((globalThis.innerHeight || 844) / 40), conversationIds: open ? [open] : [],
        },
      };
    };
    this.connection = computed(() => connectionView(this.client.status.value, this.ssh.value, this.client.lastError.value));

    // The shell delivers events as soon as hello returns, including while
    // we're still reading the saved sidebar. Only the latest route wins.
    const navigate = (open: () => void, tap?: NotificationTap) => {
      this.leftAt = 0;
      if (this.started) open();
      else this.pendingLaunch = { navigation: this.ui.navigationRevision, open, tap };
    };
    const { notificationTap: tap, url } = bridge.hello.launch;
    if (tap || url) navigate(() => {
      if (tap) this.ops.routeTap(tap.data, tap.threadId);
      if (url) this.openURL(url);
    }, url ? undefined : tap);
    this.disposers.push(
      bridge.on("notifications.tapped", ({ tap }) => navigate(() => this.ops.routeTap(tap.data, tap.threadId), tap)),
      bridge.on("url.open", ({ url }) => navigate(() => this.openURL(url))),
    );
  }

  /** Restore the tapped chat directly. Loading the previous one first marks it
   * read, even though the owner never looked at it. A collapsed folder's chat
   * can be missing from the slim cache. Other threads can be non-chat alerts. */
  private launchTarget() {
    const tap = this.pendingLaunch?.tap;
    if (!tap || this.pendingLaunch?.navigation !== this.ui.navigationRevision) return;
    const id = notificationChat(tap.data, tap.threadId);
    if (!id || (!this.sidebar.conversations.peek().has(id) && !/^\d{13}-[a-z0-9]{6}$/i.test(id))) return;
    return { id, ownerChat: (tap.data as { ownerChat?: unknown } | undefined)?.ownerChat === true };
  }

  /** The one Retry/Reconnect: bring the SSH tunnel up (if it is down) and reopen the daemon channel now. */
  reconnect(reason = "reconnect requested"): void {
    this.haptic("light");
    this.bridge.send("ssh.connect");
    this.client.reconnect(reason);
  }

  get hello(): Hello {
    return this.bridge.hello;
  }

  // ── boot ──────────────────────────────────────────────────────────

  /** Cold start: hydrate everything from storage (fast), before first render. */
  async hydrate(): Promise<void> {
    const keys = ["settings", "ui", "cache/sidebar", "cache/daemon", "cache/convIndex", FAILED_SENDS_KEY, ...ScratchpadStore.KEYS];
    const t0 = performance.now();
    const v = await this.persist.getManyJSON(keys, (read) => startup.set("hydrate", read));
    const t1 = performance.now();
    batch(() => {
      this.settings.hydrate(v.settings);
      const failed = v[FAILED_SENDS_KEY];
      if (Array.isArray(failed)) this.mergeFailedSends(failed);
      const ui = v.ui as Partial<UiSnapshot> | undefined;
      this.ui.hydrate(ui ?? null);
      if (ui?.expanded) this.sidebar.expanded.value = new Set(ui.expanded);
      this.home.hydrate(ui?.wrote);
      if (ui?.savedAt) this.leftAt = ui.savedAt;
      const sc = v["cache/sidebar"] as SidebarCache | undefined;
      // Live flags are ephemeral: never show a cached "working" state as current.
      if ((sc?.v === 1 || sc?.v === 2) && Array.isArray(sc.conversations)) {
        const partial = sc.v === 2;
        if (partial) this.sidebar.cachedFolderActivity.value = new Map(sc.folderActivity ?? []);
        this.sidebar.replaceAll(sc.conversations.map((c) => (c.streaming || c.providerWaiting ? { ...c, streaming: false, providerWaiting: false } : c)), sc.folders, true, partial);
      }
      const dc = v["cache/daemon"] as DaemonInfoSnapshot | undefined;
      if (dc?.providers) this.daemon.hydrate(dc);
      this.scratchpads.hydrate(v["cache/scratchpads"], v["ui/scratchpad-open"]);
    });
    applyTheme(this.settings.value.value.theme, this.bridge);
    const t2 = performance.now();
    this.transcripts.setCacheIndex(v["cache/convIndex"]);
    this.launchChat = this.launchTarget();
    if (this.launchChat) {
      this.ui.openConvId.value = this.launchChat.id;
      this.ui.page.value = "chat";
    }
    // A tap or link says where to go.
    if (this.pendingLaunch) this.leftAt = 0;
    else this.goHome();
    const open = this.ui.openConvId.value;
    if (open) {
      await this.transcripts.hydrateFromCache([open]);
      if (!this.foldedLoads()) this.showWork(open);
    }
    startup.set("hydrate", {
      ...(startup.detail.hydrate as object | undefined),
      readMs: Math.round(t1 - t0),
      applyMs: Math.round(t2 - t1),
      transcriptMs: Math.round(performance.now() - t2),
      sidebarRows: this.sidebar.authConversations.peek().size,
      openChat: !!open,
      openChatRows: open ? this.transcripts.peek(open)?.current.messages.length ?? 0 : 0,
    });
  }

  /** Settings retries only stores whose initial read failed. Re-reading a
   * successful store could bring back a draft the user already cleared. */
  get draftStorageState() {
    const states = [this.drafts.loadState.value, this.attachments.loadState.value, this.generation.loadState.value, this.failedStorage.loadState.value, this.chatRecovery.loadState.value];
    if (this.heldSends.value.some(send => this.blockedHolds.value.has(send.id))) states.push("failed");
    if (this.failedSends.value.some(f => f.photoId && !f.images?.length)) states.push(this.readingFailedPhotos.value ? "loading" : "failed");
    return states.includes("loading") ? "loading" : states.includes("failed") ? "failed" : "ok";
  }

  canSaveDraft(id: string): boolean {
    return this.drafts.canSave(id) && this.attachments.canSave(id);
  }

  async loadDraftStorage(): Promise<void> {
    this.retryHeldWrite();
    this.readingFailedPhotos.value = true;
    await Promise.all([this.drafts, this.attachments, this.generation, this.failedStorage, this.chatRecovery].map(async (store) => {
      if (store.loadState.peek() === "ok") return;
      await store.load();
      if (store.loadState.peek() === "ok" && this.appState.peek() === "background") await this.persist.flush();
    }));
    this.reconcileFailedSends();
    this.reconcileMessages();
    if (this.sidebar.loaded.peek() && !this.sidebar.fromCache.peek()) this.reconcileCreations();
    await this.loadFailedPhotos();
    this.retireArchivedHolds();
    if (this.draftStorageState === "failed") this.ui.toast("Saved drafts could not be read. Retry in Settings when this iPhone is unlocked.", "warning", 6000);
  }

  /** Start network + background work (after first render). */
  start(): void {
    this.started = true;
    let lastSavedRev = -1;
    const saveSidebar = (delay: number) => this.persist.schedule("cache/sidebar", delay, () => ({
      v: 2,
      savedAt: Date.now(),
      ...this.sidebar.cacheSnapshot([this.ui.openConvId.peek()]),
    } satisfies SidebarCache));
    // Only a chat hidden inside a collapsed folder adds a row to the snapshot.
    // Switching among already visible chats need not rewrite the cache.
    const extraRow = computed(() => {
      const id = this.ui.openConvId.value;
      const c = id ? this.sidebar.authConversations.value.get(id) : undefined;
      return c && !this.sidebar.inFirstPaint(c) ? id : null;
    });
    this.sidebarActions.start();
    this.disposers.push(
      this.queueOps.watchDeliveries(),
      this.client.onEvents((events) => {
        const t0 = performance.now();
        batch(() => this.handleBatch(events));
        const ms = performance.now() - t0;
        if (ms > 16) dlog(`[app] slow event batch ${ms.toFixed(1)} ms`, events.map((e) => e.type).join(","));
      }),
      this.client.onConnected((ctx) => this.onConnected(ctx)),
      this.client.status.subscribe(status => { if (status === "offline") this.ops.btw.dropUnwritten(); }),
      this.bridge.on("keyboard", (e) => { const { type: _t, ...k } = e; this.ui.keyboard.value = k; }),
      this.bridge.on("audio.level", (e) => this.voice.onLevel(e)),
      this.bridge.on("audio.interrupted", (e) => void this.voice.onInterrupted(e)),
      // Leaving the chat (swipe, switch, background) stops a live recording and keeps it.
      effect(() => {
        const live = this.voice.live.value;
        if (!live) return;
        if (this.ui.page.value !== "chat" || this.currentDraftId() !== live.draftId || this.appState.value === "background") void this.voice.suspend();
      }),
      this.bridge.on("memory.warning", () => {
        this.transcripts.releaseWarm(this.ui.openConvId.peek());
        this.images.releaseUnused();
        this.bridge.send("shell.log", { level: "warn", message: "memory warning" });
      }),
      this.settings.watch((s) => applyTheme(s.theme, this.bridge)),
      effect(() => this.chatRecovery.restoreQuotes()),
      // Show all work (the TUI's Ctrl+O) turned on: the open chat fetches the work its folded pages left out.
      // Work or Detail turned on: the open chat fetches the work its folded pages left out.
      (() => {
        let unfolded = !this.foldedLoads();
        return effect(() => {
          void this.settings.value.value;
          void this.ui.toolOutput.value;
          const now = !this.foldedLoads();
          if (now === unfolded) return;
          unfolded = now;
          const open = this.ui.openConvId.peek();
          if (unfolded && open) this.showWork(open);
        });
      })(),
      // The open chat's local live turn lights its sidebar row before the daemon summary does.
      effect(() => {
        const id = this.ui.openConvId.value;
        // A cold selection is published before openConversation requests its store.
        const streaming = id ? this.transcripts.get(id).streaming.value : false;
        this.sidebar.localStreaming.value = streaming ? id : null;
      }),
      // Persist the authoritative (pre-optimistic) sidebar: 500 ms after structural
      // changes, lazily after live-only ones (never per streaming update).
      effect(() => {
        void this.sidebar.authConversations.value;
        void this.sidebar.authFolders.value;
        const rev = this.sidebar.structureRev.value;
        if (!this.sidebar.loaded.value) return;
        const structural = rev !== lastSavedRev;
        lastSavedRev = rev;
        saveSidebar(structural ? 500 : 3000);
        // The whole list (MBs): at most every 30 s, and on background (flush).
        if (!this.sidebarRowsTimer) this.sidebarRowsTimer = setTimeout(() => void this.saveSidebarRows(), 30_000);
      }),
      effect(() => {
        void this.sidebar.expanded.value;
        void extraRow.value;
        this.ui.save();
        // Navigation alone can change the first-paint rows, even on a quiet daemon.
        if (this.sidebar.loaded.peek()) saveSidebar(300);
      }),
    );
    void this.bridge.call("identity.get").then((id) => { this.identity.value = id; }, () => {});
    const draftsLoaded = this.loadDraftStorage();
    if (typeof window !== "undefined") {
      const onHide = () => void this.flush("pagehide");
      window.addEventListener("pagehide", onHide);
      this.disposers.push(() => window.removeEventListener("pagehide", onHide));
    }
    // The old native app's data, once every store it merges into has loaded.
    void Promise.allSettled([draftsLoaded, this.voice.load()]).then(() => {
      this.legacyReady = true;
      this.importLegacy();
    });
    this.disposers.push(this.watchStartupTiming());
    this.client.sidebarCacheLoaded = this.loadSidebarRows();
    this.client.setAppState(this.appState.peek());
    this.client.start();
    this.updates.start();
    this.ops.start();
    const presence = startPresence(this);
    this.presence = presence.tracker;
    this.disposers.push(presence.dispose);
    const launch = this.pendingLaunch;
    const target = this.launchTarget();
    this.pendingLaunch = undefined;
    if (launch?.navigation === this.ui.navigationRevision) {
      if (!target) launch.open();
      else if (target.id === this.launchChat?.id) this.bridge.send("notifications.remove", { threadId: target.id });
      else {
        // A newer tap arrived during the transcript read. Open its cache too.
        this.launchChat = target;
        this.openConversation(target.id);
      }
    }
    // Prefetch the lazy renderers so math/code never flash as raw text on first sight (PAR-155).
    setTimeout(() => { void loadKatex().catch(() => {}); void loadHighlight().catch(() => {}); }, 1200);
    // Warm the rest of the transcript cache in the background.
    this.disposers.push(this.transcripts.warmRecent());
  }

  /**
   * Cold start and resume timing (ops/startup.ts): marks each stage as it
   * happens and reports once the open chat (or, with none, the sidebar) is
   * live, or after 30 s with what there is.
   */
  private watchStartupTiming(): () => void {
    const openAtStart = this.ui.openConvId.peek();
    const inbound = () => ({
      inboundKB: Math.round(this.client.inbound.chars / 1024),
      ...(this.client.inbound.wire ? { wireKB: Math.round(this.client.inbound.wire / 1024) } : {}),
      largestKB: Object.fromEntries([...this.client.inbound.largest].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => [k, Math.round(v / 1024)])),
    });
    const finish = () => startup.report(this.bridge, { firstBoot: this.hello.bundle.firstBoot, launchedIn: this.hello.appState, ...inbound() });
    const deadline = setTimeout(finish, 30_000);
    let resume: { at: number; backgroundMs: number; wasReady: boolean; active?: number; ready?: number; sidebar?: number; chat?: number; inbound0: number; wire0: number } | null = null;
    let backgroundAt = 0;
    let lastResumeReport = 0;
    const finishResume = () => {
      const r = resume;
      if (!r || r.active === undefined) return;
      resume = null;
      if (Date.now() - lastResumeReport < 20_000) return;
      lastResumeReport = Date.now();
      reportResume(this.bridge, {
        backgroundSec: Math.round(r.backgroundMs / 1000), wasReady: r.wasReady,
        ...(this.client.resumed?.fresh ? { fresh: 1 } : {}), ...(this.client.resumed?.answeredMs !== undefined ? { answered: this.client.resumed.answeredMs } : {}),
        active: r.active, ...(r.ready !== undefined ? { ready: r.ready } : {}), ...(r.sidebar !== undefined ? { sidebar: r.sidebar } : {}), ...(r.chat !== undefined ? { chat: r.chat } : {}),
        inboundKB: Math.round((this.client.inbound.chars - r.inbound0) / 1024),
        ...(this.client.inbound.wire > r.wire0 ? { wireKB: Math.round((this.client.inbound.wire - r.wire0) / 1024) } : {}),
      });
    };
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    const stop = [
      effect(() => {
        const ssh = this.ssh.value;
        if (ssh?.state === "connected") startup.mark("ssh", ssh.connectedAt ? Math.round(ssh.connectedAt - performance.timeOrigin) : undefined);
      }),
      effect(() => {
        const status = this.client.status.value;
        if (status === "handshaking") startup.mark("channel");
        if (status === "ready") {
          startup.mark("ready");
          if (resume && resume.ready === undefined) resume.ready = Math.round(performance.now() - resume.at);
        }
      }),
      effect(() => {
        if (!this.sidebar.loaded.value) return;
        void this.sidebar.authConversations.value;
        startup.mark("sidebar");
        if (resume && resume.sidebar === undefined && !resume.wasReady) resume.sidebar = Math.round(performance.now() - resume.at);
        if (!openAtStart) finish();
      }),
      this.client.onEvents((events) => {
        const id = this.ui.openConvId.peek();
        if (!id || !events.some((e) => e.type === "conversation_loaded" && e.convId === id)) return;
        if (id === openAtStart && !("chat" in startup.marks)) {
          startup.mark("chat");
          requestAnimationFrame(() => { startup.mark("chatPaint"); finish(); });
        }
        if (resume && resume.chat === undefined) {
          resume.chat = Math.round(performance.now() - resume.at);
          finishResume();
        }
      }),
      effect(() => {
        const state = this.appState.value;
        if (state === "background") { backgroundAt = performance.now(); return; }
        // From the first sign of the way back: the chat can be there before the app is.
        if (backgroundAt) resume = { at: performance.now(), backgroundMs: performance.now() - backgroundAt, wasReady: this.client.status.peek() === "ready", inbound0: this.client.inbound.chars, wire0: this.client.inbound.wire };
        backgroundAt = 0;
        if (state !== "active" || !resume || resume.active !== undefined) return;
        resume.active = Math.round(performance.now() - resume.at);
        if (resumeTimer) clearTimeout(resumeTimer);
        if (resume.chat !== undefined) return finishResume();
        resumeTimer = setTimeout(finishResume, 20_000);
      }),
    ];
    return () => { clearTimeout(deadline); if (resumeTimer) clearTimeout(resumeTimer); for (const s of stop) s(); };
  }

  /**
   * After first paint: the whole stored conversation list, for the digest the
   * first connection sends, and for the sidebar until the daemon's list is in
   * (the first-paint cache held only the rows shown at once).
   */
  private async loadSidebarRows(): Promise<void> {
    const t0 = performance.now();
    const restored = await this.client.sidebarCache.restore(this.persist.getText(SIDEBAR_ROWS_KEY));
    if (!restored) return;
    startup.set("sidebarRows", { ...restored, ms: Math.round(performance.now() - t0) });
    // The whole stored list fills the sidebar only when the daemon's is slow to come (offline, a slow link):
    // parsing MBs right away would hold up the connection the live list arrives on.
    setTimeout(() => {
      if (this.sidebar.loaded.peek() || !this.sidebar.cachedFolderActivity.peek()) return;
      const all = this.client.sidebarCache.parsed();
      if (all) this.sidebar.replaceAll((all.conversations as ConversationSummary[]).map((c) => (c.streaming || c.providerWaiting ? { ...c, streaming: false, providerWaiting: false } : c)), all.folders as import("../daemon/types").FolderSummary[], true);
    }, 3000);
  }

  /** token-stats-on-demand: ask for a fresh token_stats (the Token statistics screen). */
  requestTokenStats(): void {
    if (this.client.status.peek() === "ready") this.client.send({ type: "get_token_stats" });
  }

  /** Every (re)connection, before the bootstrap ping: catch up the open chat first. */
  private onConnected(ctx: ConnectedContext): void {
    this.retryHeldWrite();
    const id = this.ui.openConvId.value;
    if (id && !id.startsWith("pending:")) this.requestLoad(id, ctx);
    this.ops.onConnected(ctx);
  }

  private onAppState(state: "active" | "inactive" | "background"): void {
    this.appState.value = state;
    if (!this.started) return; // No flush or imports before hydration.
    // The shell says "inactive" on the way back in, before the app is on screen.
    if (state !== "background" && this.leftAt && this.isIdle()) this.goHome();
    this.ops.onAppState(state);
    clearTimeout(this.awayTimer);
    if (state === "background") {
      this.leftAt = Date.now();
      this.awayTimer = setTimeout(() => this.goAway(), AWAY_MS);
      void this.flush();
    } else this.comeBack();
    if (state === "active") {
      this.retryHeldWrite();
      this.importLegacy(); // the shell defers its copy while the device is locked
      const id = this.ui.openConvId.value;
      if (id && this.ui.page.value === "chat") this.bridge.send("notifications.remove", { threadId: id });
    }
  }

  /** Gone for longer than a glance at something else; until then the link and what is on it stay up. */
  readonly away = signal(false);
  private awayTimer: ReturnType<typeof setTimeout> | undefined;
  /** The open chat is not open on whale: closed while he is away, or only looked at. */
  private detached = false;

  /** Whale must not take a suspended app for a reader: messages to the open chat count as unread from here. */
  private goAway(): void {
    if (this.appState.peek() !== "background") return;
    this.away.value = true;
    const open = this.ui.openConvId.peek();
    if (this.detached || !open || open.startsWith("pending:")) return;
    this.detached = true;
    this.client.send({ type: "unsubscribe", convId: open });
  }

  private comeBack(): void {
    this.away.value = false;
    const open = this.ui.openConvId.peek();
    if (this.detached && open) this.requestLoad(open);
    this.detached = false;
  }

  private legacyReady = false;
  private legacyRun: Promise<void> | null = null;

  /** Import the old native app's data if the shell left any (state/legacy-import.ts). */
  private importLegacy(): void {
    if (!this.legacyReady || this.legacyRun || this.draftStorageState !== "ok") return;
    // A one-time migration: its code is a lazy chunk.
    this.legacyRun = import("./legacy-import").then((m) => m.importLegacy(this))
      .catch((e: unknown) => this.bridge.send("shell.log", { level: "warn", message: `legacy import failed: ${String(e)}` }))
      .finally(() => { this.legacyRun = null; });
  }

  /** Persist everything scheduled (drafts, ui, caches). */
  async flush(mode?: "pagehide"): Promise<void> {
    this.ui.save(0);
    const open = this.ui.openConvId.value;
    if (open) this.transcripts.saveSoon(open);
    await Promise.all([this.persist.flush(mode), this.sidebarRowsTimer ? this.saveSidebarRows() : null]);
    this.chatRecovery.releaseSaved();
    this.retireArchivedHolds();
    if (mode !== "pagehide") await this.persist.settleDraftWrites();
  }

  private sidebarRowsTimer: ReturnType<typeof setTimeout> | null = null;
  private sidebarRowsSaved = -1;

  /** The whole conversation list (digest-sync copy), compressed, when it changed since the last save. */
  private async saveSidebarRows(): Promise<void> {
    if (this.sidebarRowsTimer) clearTimeout(this.sidebarRowsTimer);
    this.sidebarRowsTimer = null;
    const cache = this.client.sidebarCache;
    if (cache.revision === this.sidebarRowsSaved) return;
    const revision = cache.revision;
    const text = cache.encode();
    if (!text) return;
    try {
      await this.persist.setText(SIDEBAR_ROWS_KEY, await packRows(text));
      this.sidebarRowsSaved = revision;
    } catch { /* the next change retries */ }
  }

  /** Work that only exists in this page, even for a manual reload. */
  private reloadBlocker(): string | null {
    if (this.ui.composerComposing.peek()) return "Waiting for keyboard input to finish.";
    if (this.heldSends.peek().length || this.flushing.size || this.composer.submitting.peek().size) return "Waiting for pending messages to finish sending.";
    if (this.voice.busy || this.voice.jobs.peek().size) return "Waiting for voice recording or transcription to finish.";
    if (this.turns.rewinding.peek()) return "Waiting for conversation rewind to finish.";
    if (this.queueOps.pullingBack) return "Waiting for a queued message to return to its draft.";
    if (this.attachments.hasImports) return "Waiting for attachments to finish importing.";
    if (this.drafts.hasDeferredEdits || this.attachments.hasDeferredEdits || this.generation.hasDeferredEdits || this.deferredFailures) {
      return this.draftStorageState === "failed" ? "Retry protected draft storage in Settings before reloading." : "Waiting for saved drafts to load.";
    }
    return null;
  }

  private safeToReload(): boolean {
    if (this.ui.touching.value || this.ui.paging.value || this.ui.sheetOpen.value) return false;
    return !this.ops.btw.hasPrivateWork && !this.reloadBlocker();
  }

  isIdle(): boolean {
    if (!this.safeToReload() || this.ui.composerFocused.value) return false;
    const draftId = this.currentDraftId();
    if (this.drafts.get(draftId).trim()) return false;
    return Date.now() - this.lastTypedAt > 3000;
  }

  // ── event routing ─────────────────────────────────────────────────

  private handleBatch(events: Event[]): void {
    // Consecutive summaries can share one sidebar copy. Pending edits
    // need each intermediate acknowledgement, so route them individually.
    let updates: Map<string, ConversationSummary> | undefined;
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      const more = events[i + 1]?.type === "conversation_updated";
      if (e.type === "conversation_updated" && more && !this.sidebar.pending.size) updates ??= new Map();
      this.handleEvent(e, updates);
      if (updates && !more) {
        this.sidebar.upsertMany(updates.values());
        updates = undefined;
      }
    }
  }

  handleEvent(e: Event, updates?: Map<string, ConversationSummary>): void {
    if (e.type === "conversations_list" && e.sidebarPartial) {
      // The rest is in flight. No deletion reconciliation, badge persistence
      // or pending edit acknowledgement against an incomplete membership.
      if (!this.sidebar.loaded.peek() && !this.sidebar.pending.size) {
        this.sidebar.replaceAll(e.conversations, e.folders, true);
        this.sidebar.firstPageCounts.value = e.sidebarPartial.folderConversationCounts;
        startup.mark("sidebarFirstPage");
      }
      return;
    }
    if (e.type === "user_message" || e.type === "queue_updated"
      || e.type === "conversation_loaded" || e.type === "conversation_history_loaded" || e.type === "history_updated") {
      this.chatRecovery.observe(e);
      if (this.failedSends.peek().length) this.reconcileFailedSends(e);
      this.reconcileMessages(e);
    }
    this.turns.observeStops(e);
    const rewind = this.turns.observeRewind(e);
    if (rewind === "suppress") return;
    const convId = (e as { convId?: string }).convId;
    // Completion notifications need the previous state even when the same
    // chat has already started or finished streaming in this delivery.
    const prev = e.type === "conversation_updated" ? updates?.get(e.summary.id) ?? this.sidebar.conversations.peek().get(e.summary.id) : undefined;
    if (this.ops.observe(e, prev)) return;
    switch (e.type) {
      case "chat_preview": {
        if (e.convId !== this.ui.openConvId.peek() || this.viewOf(e.convId) !== "chat") break;
        const store = this.transcripts.peek(e.convId);
        store?.showPreview(e);
        if (store?.preview.peek()) startup.mark("chatPreview");
        break;
      }
      case "conversation_loaded": {
        const store = this.transcripts.peek(e.convId);
        if (!store) return;
        // An A → B → A switch can have two opens in flight. An older page
        // cannot finish the latest spinner or replace its render-only preview.
        if (rewind === "legacy-load") {
          // Older daemons answer a rewind with a replacement opening page.
          store.loadReqId = e.reqId!;
          store.historyReqId = null;
          store.loadingOlder.value = false;
          store.olderError.value = null;
        } else if (e.reqId && store.loadReqId && (e.reqId !== store.loadReqId || !store.loading.peek())) return;
        this.ops.btw.apply(e);
        dlog("[app] conversation_loaded", e.reqId, "latest", store.loadReqId, "entries", e.entries.length);
        store.dispatch(e);
        store.loading.value = false;
        store.loadError.value = null;
        // The daemon follows the page with the next older one (the open's initialBackfill): wait for it.
        if (e.initialBackfillReqId && e.reqId === store.loadReqId) {
          store.historyReqId = e.initialBackfillReqId;
          store.loadingOlder.value = true;
          store.olderError.value = null;
        }
        if (e.convId === this.ui.openConvId.peek() && e.reqId === store.loadReqId) this.afterLoaded(store.convId, e);
        this.transcripts.saveSoon(e.convId);
        break;
      }
      case "conversation_history_loaded": {
        const store = this.transcripts.peek(e.convId);
        if (!store || !store.loadingOlder.peek() || (e.reqId && e.reqId !== store.historyReqId)) return;
        store.dispatch(e);
        store.loadingOlder.value = false;
        store.historyReqId = null;
        if (store.current.needsReload && !store.loading.peek() && this.ui.openConvId.peek() === e.convId) this.requestLoad(e.convId);
        break;
      }
      case "conversation_updated": {
        this.reconcileCreations(e.summary);
        // Only an open chat is guaranteed the end of its stream.
        if (!e.summary.streaming) this.endDetachedTurn(e.summary.id);
        if (updates) updates.set(e.summary.id, e.summary);
        else this.sidebar.apply(e);
        break;
      }
      case "conversation_deleted":
        this.sidebar.apply(e);
        this.sidebarActions.reconcileSelection(e);
        this.transcripts.forget(e.convId);
        this.sidebar.removeQueuedFor(e.convId);
        if (this.ui.openConvId.peek() === e.convId) {
          this.ui.openConvId.value = null;
          this.ui.save();
        }
        break;
      case "queue_notice": {
        // PAR-263 / PAR-129: a "✗ …" notice row in the conversation it concerns (TUI wording),
        // and a toast unless that row is on screen. Each notice is its own row (no dedupe).
        const color = e.level === "error" ? "error" : "warning";
        if (convId) this.transcripts.peek(convId)?.dispatch({ type: "local_notice", text: `✗ ${e.message}`, color, id: `queue:${e.queueId}:${++this.noticeSeq}` });
        if (!convId || convId !== this.ui.openConvId.value || this.ui.page.value !== "chat") this.ui.toast(e.message, color);
        break;
      }
      case "error": {
        if (!e.reqId && (!convId || convId === this.ui.openConvId.value)) this.notice(`✗ ${e.message}`, "error");
        // A pushed initial backfill that failed: nobody else is waiting on its reqId.
        const store = convId ? this.transcripts.peek(convId) : undefined;
        if (store && e.reqId && store.historyReqId === e.reqId) {
          store.historyReqId = null;
          store.loadingOlder.value = false;
          store.olderError.value = e.message;
        }
        break;
      }
      case "voice_transcript":
        this.voiceNotes.onTranscript(e);
        break;
      case "scratchpads":
      case "scratchpad_updated":
        this.scratchpads.apply(e);
        break;
      default:
        if (this.sidebar.apply(e)) {
          if (e.type === "conversation_restored" || e.type === "conversation_unwound") this.reconcileCreations(e.summary);
          if (e.type === "conversations_list" || e.type === "conversation_moved") {
            this.reconcileCreations();
            this.transcripts.reconcileDetached(this.ui.openConvId.peek(), this.sidebar.authConversations.peek());
          } else if (e.type === "sidebar_state_patched") {
            for (const id of e.removedConversationIds ?? []) this.endDetachedTurn(id);
            for (const row of e.conversations ?? []) {
              // The other rows in the sidebar may still be from disk.
              this.reconcileCreations(row);
              if (!row.streaming) this.endDetachedTurn(row.id);
            }
          } else if (e.type === "conversation_restored" && !e.summary.streaming) {
            this.endDetachedTurn(e.summary.id);
          }
          this.sidebarActions.reconcileSelection(e);
          if (e.type === "conversation_unwound") {
            const store = this.transcripts.route(e);
            if (store && e.convId === this.ui.openConvId.peek() && (store.current.needsReload || store.loading.peek())) {
              // Supersede a page requested before the cut, or refill an incomplete prefix.
              this.requestLoad(e.convId);
            } else if (store) this.transcripts.saveSoon(e.convId);
          }
          break;
        }
        if (this.daemon.apply(e)) {
          if (e.type === "tools_available") {
            this.persist.schedule("cache/daemon", 2000, () => this.daemon.snapshot());
            // Each connection's bootstrap: the daemon forgot this client's presence.
            this.presence?.connected();
          }
          break;
        }
        if (TRANSCRIPT_EVENTS.has(e.type) && convId) {
          const store = this.transcripts.route(e as Event & { convId?: string });
          if (store && e.type === "history_updated" && e.resetHistoryWindow) {
            // A trim invalidates absolute cursors, even when the new window
            // starts at exactly the same entry and block as the old one.
            store.historyReqId = null;
            store.loadingOlder.value = false;
            store.olderError.value = null;
            if (store.loading.peek()) {
              if (this.ui.openConvId.peek() === convId) this.requestLoad(convId);
              else store.loading.value = false;
            }
          }
          if (store && (e.type === "message_complete" || e.type === "streaming_stopped" || e.type === "history_updated")) {
            this.transcripts.saveSoon(convId);
          }
          if (store?.current.needsReload && !store.loading.peek() && convId === this.ui.openConvId.peek()) this.requestLoad(convId);
        }
    }
  }

  private endDetachedTurn(id: string): void {
    if (this.ui.openConvId.peek() !== id) this.transcripts.peek(id)?.dispatch({ type: "detached_turn_ended" });
  }

  /** Don't speculate on extra history before the tapped chat's summary
   * arrives. The viewport will still ask if the opening page is short. */
  private chatPage(convId: string): boolean {
    const row = this.sidebar.conversations.peek().get(convId);
    return currentView(this.viewFlags(), row ? offersChat(row) : convId === this.launchChat?.id) === "chat";
  }

  private afterLoaded(convId: string, e: ConversationLoadedEvent): void {
    const store = this.transcripts.peek(convId);
    if (!store) return;
    // Chat already requests enough visible rows. Transcript asks near the
    // top (including sparse first screens); hidden work loads when revealed.
    if (this.chatPage(convId)) return;
    // Pre-buffer one more page so the first upward scroll never waits (an older daemon did not push it).
    const visible = store.current.messages.length;
    if (e.hasOlderHistory && visible < 24) this.loadOlder(convId, "initial-backfill");
    if (!this.foldedLoads()) return;
    // Folded: fetch the newest screen's work in the background, so opening the newest fold or
    // Show all work at the bottom needs no round trip (TUI: prefetchBottomScreen).
    // Let the immediately following page land first so a short opening
    // window can prefetch the whole screen with one request.
    setTimeout(() => {
      if (this.ui.openConvId.peek() !== convId || store.loadReqId !== e.reqId || !this.foldedLoads() || this.viewOf(convId) === "chat") return;
      const { rows, cols } = historyViewport();
      void this.elided.fill(convId, (msgs, skip) => bottomScreenRefs(msgs, rows, Math.max(20, cols - 6), skip), { maxBytes: PREFETCH_SCREEN_BYTES, perBlock: true });
    }, 0);
  }

  /**
   * Show all work (the TUI's Ctrl+O) in a chat whose folded pages left the work
   * out: the work around the view comes first and the chat stays folded until
   * it is in (TUI: unfoldAfterElidedLoad). Rows further up fetch theirs as they
   * mount.
   */
  showWork(convId: string): void {
    const store = this.transcripts.peek(convId);
    if (!store || store.unfolding.peek() || !hasElided(store.current.messages, store.elidedUnavailable)) return;
    const anchor = this.ui.anchors.get(convId);
    const topKey = anchor && !anchor.bottom ? anchor.key : null;
    const wanted = refsFromView(store.current.messages, topKey, store.elidedUnavailable);
    if (!wanted.length) return;
    store.unfolding.value = true;
    void this.elided.fillRefs(convId, wanted).finally(() => { store.unfolding.value = false; });
  }

  openURL(url: string): void {
    const m = /^exocortex:\/\/conversation\/([A-Za-z0-9._-]+)/.exec(url);
    if (m) void this.sidebarActions.openDeepLink(m[1]!);
  }

  // ── navigation ────────────────────────────────────────────────────

  setPage(page: Page): void {
    if (this.ui.page.value === page) return;
    this.ui.navigationRevision++;
    this.ui.page.value = page;
    this.ui.save();
    if (page === "chat") {
      const id = this.ui.openConvId.value;
      if (id) this.bridge.send("notifications.remove", { threadId: id });
    }
  }

  /** Open a conversation (or `null` for a new chat in `folderId`) and show the chat page. */
  /** After a while away: his home chat at its newest message, already there when the app shows. */
  private goHome(): void {
    const away = this.leftAt ? Date.now() - this.leftAt : 0;
    this.leftAt = 0;
    const id = away >= HOME_AFTER_MS ? this.home.chat() : null;
    if (!id) return;
    const here = this.ui.openConvId.peek() === id;
    if (here && this.ui.page.peek() === "chat") return;
    if (!here) this.ui.anchors.delete(id);
    if (!this.started) {
      this.ui.openConvId.value = id;
      this.ui.page.value = "chat";
      return;
    }
    this.ui.jump = true;
    this.openConversation(id);
  }

  openConversation(convId: string | null, opts: { folderId?: string | null; page?: boolean } = {}): void {
    this.leftAt = 0;
    this.ui.navigationRevision++;
    const prev = this.ui.openConvId.value;
    batch(() => {
      if (convId === null) {
        this.ui.newChatFolderId.value = opts.folderId ?? null;
        this.ui.newChatRevision.value += 1;
      }
      this.ui.openConvId.value = convId;
      if (opts.page !== false) {
        this.ui.page.value = "chat";
        this.ui.pageRequest.value += 1;
      }
    });
    this.ui.save();
    // Detail is per conversation (the TUI's Ctrl+Shift+I), Chat/Messages/Work are saved.
    if (prev !== convId) this.ui.toolOutput.value = false;
    if (prev && prev !== convId) {
      this.cancelOfflineOpen?.();
      const old = this.transcripts.peek(prev);
      if (old) old.preview.value = null;
      this.client.send({ type: "unsubscribe", convId: prev });
    }
    if (!convId) return;
    this.bridge.send("notifications.remove", { threadId: convId });
    const store = this.transcripts.get(convId);
    if (!store.current.loaded && !store.current.fromCache) void this.transcripts.hydrateFromCache([convId]);
    if (prev !== convId || (!store.current.loaded && !store.loading.peek())) this.requestLoad(convId);
    if (!this.foldedLoads()) this.showWork(convId);
  }

  /**
   * load_conversation: subscribes and marks it read, except while the app is
   * away, when it only looks (`peek`). Stale answers are ignored by reqId.
   */
  requestLoad(convId: string, ctx?: ConnectedContext): void {
    const peek = this.appState.peek() === "background";
    const isOpen = () => this.ui.openConvId.peek() === convId;
    if (isOpen()) this.detached = peek;
    this.cancelOfflineOpen?.();
    const store = this.transcripts.get(convId);
    const reqId = this.client.newReqId("load");
    dlog("[app] requestLoad", convId, reqId, ctx ? "handshake" : "request");
    store.preview.value = null;
    store.loadError.value = null;
    store.loadReqId = reqId;
    store.historyReqId = null;
    store.loadingOlder.value = false;
    store.loading.value = true;
    // Before the channel opens, onConnected will request only the final
    // selection. A second request queued for "ready" would reopen old tabs.
    const status = this.client.status.peek();
    if (!ctx && status !== "ready" && status !== "handshaking") {
      // Only the current chat needs a delayed offline notice. Holding a
      // readiness promise per tap would keep evicted transcripts alive.
      const timer = setTimeout(() => {
        this.cancelOfflineOpen = undefined;
        if (store.loadReqId !== reqId || this.ui.openConvId.peek() !== convId) return;
        store.loading.value = false;
        store.loadError.value = "Waiting for a connection. Your draft is safe.";
      }, 20_000);
      this.cancelOfflineOpen = () => {
        clearTimeout(timer);
        this.cancelOfflineOpen = undefined;
        if (store.loadReqId === reqId) store.loading.value = false;
      };
      return;
    }
    const { rows, cols } = historyViewport();
    // Folded turns are a few rows each, so the daemon sends more of them (PAR-403), and
    // without the work they hide (history-folded-elision; fetched when shown).
    const folded = this.foldedLoads();
    const chat = folded && currentView(this.viewFlags(), true) === "chat";
    const ownerChat = chat && this.chatPage(convId);
    const historyBase = store.historyBase;
    const preview = !peek && ownerChat && !historyBase && !store.current.loaded && !store.current.messages.length;
    // Preview and initialBackfill are mutually exclusive on the wire. Chat
    // pages by proximity to the top. Other views keep their speculative page.
    const cmd = {
      type: "load_conversation" as const, reqId, convId, requestedAt: Date.now(), turns: 10,
      viewport: { rows, cols, ...(folded ? { folded } : {}), ...(chat ? { chat } : {}) },
      ...(preview ? { chatPreview: true as const } : {}),
      ...(peek ? { peek } : {}),
      ...(!peek && !ownerChat && !historyBase ? { initialBackfill: { reqId: this.client.newReqId("hist"), turns: INITIAL_BACKFILL_TURNS } } : {}),
    };
    const options = {
      historyBase: historyBase ?? undefined, accept: (e: Event) => e.type === "conversation_loaded" && e.convId === convId, waitForReady: false,
      // An open subscribes on the daemon. Recheck both the first write and
      // any full-page retry after a bad delta, even after A → B → A.
      beforeWrite: () => {
        if (!isOpen() || store.loadReqId !== reqId || !store.loading.peek() || this.transcripts.peek(convId) !== store) {
          throw new Error("Conversation load superseded.");
        }
      },
    };
    const req = ctx ? ctx.request(cmd, options) : this.client.request(cmd, options);
    req.catch((err: unknown) => {
      if (store.loadReqId !== reqId || !store.loading.peek()) return;
      store.preview.value = null;
      store.loading.value = false;
      if (!isOpen()) return;
      // The next link loads it by itself: waiting for that is no error yet.
      if (err instanceof ConnectionLostError && this.client.status.peek() !== "ready") return this.requestLoad(convId);
      store.loadError.value = err instanceof DaemonError ? err.message : "The conversation did not respond. Retry to resync; your draft is safe.";
    });
  }

  loadOlder(convId: string, source: "viewport" | "initial-backfill" = "viewport"): void {
    const store = this.transcripts.peek(convId);
    if (!store) return;
    const s = store.current;
    if (!s.loaded || !s.window.hasOlder || store.loadingOlder.value || store.loading.value) return;
    if (s.window.startIndex <= 0 && s.window.startBlockIndex <= 0) return;
    const reqId = this.client.newReqId("hist");
    store.historyReqId = reqId;
    store.loadingOlder.value = true;
    store.olderError.value = null;
    this.client.request({
      type: "load_conversation_history", reqId, convId, requestSource: source,
      beforeEntryIndex: s.window.startIndex,
      ...(s.window.startBlockIndex > 0 ? { beforeBlockIndex: s.window.startBlockIndex } : {}),
      turns: source === "initial-backfill" ? INITIAL_BACKFILL_TURNS : OLDER_PAGE_TURNS,
      ...(this.foldedLoads() ? { folded: true } : {}),
    }, {
      accept: (e) => e.type === "conversation_history_loaded" && e.convId === convId,
      beforeWrite: () => {
        if (store.historyReqId !== reqId) throw new Error("Earlier history request superseded.");
      },
    }).catch((err: unknown) => {
      if (store.historyReqId !== reqId) return;
      store.historyReqId = null;
      store.loadingOlder.value = false;
      store.olderError.value = err instanceof Error ? err.message : "Earlier history timed out.";
    });
  }

  loadToolOutputs(convId: string, toolCallIds: string[]): void {
    const store = this.transcripts.peek(convId);
    if (!store) return;
    const requested = store.missingToolResults(toolCallIds);
    const ids = [...requested.keys()];
    if (!ids.length) return;
    store.toolOutputsLoading.value = new Set([...store.toolOutputsLoading.value, ...ids]);
    const revision = store.toolOutputRevision;
    const current = () => store.toolOutputRevision === revision && this.transcripts.peek(convId) === store;
    const settle = (event?: ToolOutputsLoadedEvent) => {
      if (!current()) return;
      const retry = store.applyToolOutputs(requested, event);
      if (retry.length) this.loadToolOutputs(convId, retry);
    };
    this.client.request<ToolOutputsLoadedEvent>({ type: "load_tool_outputs", convId, toolCallIds: ids }, {
      accept: (e) => e.type === "tool_outputs_loaded" && e.convId === convId,
      beforeWrite: () => { if (!current()) throw new Error("Tool output request superseded."); },
    }).then(settle, () => settle());
  }

  // ── composing ─────────────────────────────────────────────────────

  currentDraftId(): string {
    return this.ui.openConvId.value ?? newDraftId(this.ui.newChatFolderId.value);
  }

  /** True when the open chat has a running turn (sends then queue). */
  /** The view flags: saved Messages/Work settings and this conversation's Detail. */
  viewFlags(): ViewFlags {
    const s = this.settings.value.value;
    return { showAllMessages: s.showAllMessages, showTurnWork: s.showTurnWork, toolOutput: this.ui.toolOutput.value };
  }

  /** The open view of a conversation (state/view.ts): Chat only where the daemon gives it one. */
  viewOf(convId: string | null): TranscriptView {
    const summary = convId ? this.sidebar.conversations.value.get(convId) : undefined;
    // A local banner carries the daemon's last Chat flag. Allow an
    // immediate offline reply until a real summary takes precedence.
    const owner = summary ? offersChat(summary) : convId === this.launchChat?.id && this.launchChat.ownerChat;
    return currentView(this.viewFlags(), owner);
  }

  /** Pick a view (the chat menu). Work or Detail fetch the work their folded pages left out first. */
  setView(view: TranscriptView): void {
    const next = flagsForView(view, this.viewFlags());
    this.applyViewFlags(next);
  }

  applyViewFlags(next: ViewFlags): void {
    const s = this.settings.value.peek();
    batch(() => {
      if (s.showAllMessages !== next.showAllMessages || s.showTurnWork !== next.showTurnWork) {
        this.settings.update({ showAllMessages: next.showAllMessages, showTurnWork: next.showTurnWork });
      }
      this.ui.toolOutput.value = next.toolOutput;
    });
  }

  /** History arrives folded (work left out) while the view folds it. */
  private foldedLoads(): boolean {
    return isFoldedView(currentView({ ...this.viewFlags(), showAllMessages: true }, false));
  }

  isStreaming(convId: string | null): boolean {
    if (!convId) return false;
    const store = this.transcripts.peek(convId);
    return !!store?.streaming.value || !!this.sidebar.conversations.value.get(convId)?.streaming;
  }

  /**
   * Submit the composer text for the open chat: a slash command, a new
   * conversation, a direct send, or (while a turn runs) a queued message.
   */
  submit(text: string, opts: SubmitOptions = {}): Promise<boolean> {
    return submitPrompt(this, text, opts);
  }

  /**
   * Final delivery of a submission (commands/submit.ts) with the draft's
   * attachments (images inline, documents as text envelopes): new chat,
   * direct send, timed queue while streaming, or the daemon's idle queue.
   */
  async deliver(d: Delivery, prepare?: () => Promise<boolean>): Promise<boolean> {
    const draftId = d.origin.draftId ?? this.currentDraftId();
    /** Nothing was taken from the draft yet. A recording has no draft of its own to stay in. */
    const refuse = (): false => {
      if (d.voice) this.attachments.restore(draftId, [d.voice]);
      return false;
    };
    if (this.turns.isRewinding(d.convId)) {
      this.ui.toast(TURN_TEXT.rewinding, "warning");
      return refuse();
    }
    const attachments = d.voice ? [d.voice] : this.attachments.get(draftId);
    const items = d.images?.length ? [...attachments, ...d.images] : attachments;
    if (items.length > MAX_ATTACHMENTS) {
      this.attachments.errorFor(draftId).value = ATTACH_ERRORS.tooMany;
      return refuse();
    }
    if (!d.voice && this.attachments.importingFor(draftId).peek() > 0) return false;
    if (items.length && submissionBytes(d.body, items) > MAX_MESSAGE_BYTES) {
      this.attachments.errorFor(draftId).value = ATTACH_ERRORS.budget;
      return refuse();
    }
    const body = attachments.some((a) => a.kind !== "image") ? resolveText(d.body, attachments) : d.body;
    if (d.convId) this.home.note(d.convId);
    const images = [...(d.images ?? []), ...toImageAttachments(attachments)];
    // Claim one complete submission before a modifier can wait on the wire.
    // Anything typed, attached or quoted after this point belongs to the next one.
    if (!d.voice) {
      if (attachments.length) this.attachments.clear(draftId);
      if (d.convId) this.drafts.clear(draftId);
    }
    this.voiceNotes.rememberItems(attachments);
    // Capture a scheduled reply before any settings request. Its quote
    // stays selected until the daemon accepts this queue entry.
    const reply = !d.convId || d.idle?.command ? undefined
      : d.reply ?? (d.idle ? this.chatReplies.peek().get(d.convId) : this.takeReply(d.convId));
    const fromChat = !!d.convId && !d.idle && (d.origin.fromChat ?? this.viewOf(d.convId) === "chat");
    // Explicit submission images go on the wire before the composer tray.
    // Include them once in every recovery path, in that same order.
    const restoreAttachments = d.images?.length ? [...fromImageAttachments(d.images), ...attachments] : attachments;
    const origin = { ...d.origin, draftId, fromChat, restoreAttachments,
      ...(reply && d.convId ? { replyVersion: this.replyVersion(d.convId) } : {}) };
    const creating = d.convId && this.creating.get(d.convId);
    if (creating && d.convId) {
      const { first, waiting, watch } = creating;
      const id = watch.take();
      const copy: ChatSubmission = { id, scope: first.scope, convId: d.convId, creation: first.creation,
        text: body, images, replyTo: reply, origin, at: Date.now(), order: this.chatRecovery.nextOrder() };
      const saved = this.chatRecovery.protect(copy);
      const confirmed = await new Promise<boolean>(resolve => {
        waiting.push({ id, text: origin.restoreText ?? d.body, attachments: restoreAttachments, resolve });
      });
      if (!confirmed) return false; // newConversation recovered it with the draft
      if (!await saved) return this.chatNotSaved(copy);
      if (this.chatRecovery.scope() !== first.scope) {
        this.chatRecovery.keep(id, "unsent");
        return false;
      }
      origin.creationCopy = id;
    }
    const delivery = { ...d, origin, body, reply, ...(images.length ? { images } : {}) };
    if (fromChat && d.convId) {
      const scope = this.chatRecovery.scope();
      if (prepare || this.preparingChats.peek().some(h => h.scope === scope && h.convId === d.convId)) {
        return this.prepareChat(delivery, d.convId, scope, prepare);
      }
    }
    if (prepare && !await prepare()) {
      this.restoreDraft(draftId, origin.restoreText ?? d.body, restoreAttachments);
      if (reply && d.convId && !d.idle) this.returnReply(d.convId, reply, origin.replyVersion);
      if (origin.creationCopy) this.retireAfterDraft(draftId, [origin.creationCopy]);
      return false;
    }
    const pending = this.deliverNow(delivery);
    if (origin.creationCopy && !fromChat) {
      const sent = await pending;
      if (sent) this.chatRecovery.retire(origin.creationCopy, true);
      else this.retireAfterDraft(draftId, [origin.creationCopy]);
      return sent;
    }
    return pending;
  }

  /** Send a finished recording to the chat it was made in, as a message of its own. */
  sendVoice(draftId: string, voice: VoiceItem, onKept: () => void): Promise<boolean> {
    const convId = this.sidebar.conversations.peek().has(draftId) || this.creating.has(draftId) ? draftId : null;
    return this.deliver({ convId, body: "", voice, origin: { draftId, restoreText: "", onKept } });
  }

  private retireAfterDraft(draftId: string, ids: string[], cleanup?: () => void): void {
    if (!this.canSaveDraft(draftId)) return;
    const keys = [`drafts/${storageId(draftId)}`, this.attachments.storageKey(draftId)];
    void this.persist.flushDrafts(keys).then(saved => {
      if (!saved) return;
      for (const id of ids) this.chatRecovery.retire(id);
      cleanup?.();
    });
  }

  /** Settings can take a round trip before a Chat submission knows whether
   * to start or join a turn. Protect both possible receipts in one save.
   * Later taps in this chat wait for the settings in their original order. */
  private async prepareChat(d: Delivery, convId: string, knownScope: string | undefined, prepare?: () => Promise<boolean>): Promise<boolean> {
    const { origin, body: text, images, reply: replyTo } = d;
    const draft = origin.draftId ?? convId;
    const id = origin.creationCopy ?? uuid().toLowerCase();
    if (!origin.creationCopy) this.chatRecovery.reserve(id, draft);
    const scope = knownScope ?? await this.bridge.call("ssh.status").then(daemonScope, () => null);
    if (!scope) {
      this.failSend(draft, origin.restoreText ?? text, "Not sent: waiting for a connection.", { send: origin, reply: replyTo, err: null });
      this.chatRecovery.release(id);
      return false;
    }
    const prior = this.preparingChats.peek().findLast(h => h.scope === scope && h.convId === convId);
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const at = Date.now();
    const chat: HeldSend = { id, at, scope, convId, text, images, replyTo, origin,
      order: this.chatRecovery.nextOrder(), waitingFor: "link" };
    const ready = () => this.client.status.peek() === "ready" && this.chatRecovery.scope() === scope;
    const handoff = () => ({
      readyOn: this.client.connections.peek(), epoch: this.client.deliveryEpoch,
      attempt: { startedAt: Date.now(), id: this.client.directSendIds ? uuid().toLowerCase() : undefined, queueIfBusy: uuid().toLowerCase() },
    });
    let channel = ready() ? handoff() : undefined;
    this.preparingChats.value = [...this.preparingChats.peek(), { ...chat, done }];
    try {
      const saved = await this.chatRecovery.protect(chat, channel?.attempt);
      if (saved) this.chatRecovery.release(id);
      if (prior) await prior.done;
      if (!saved) return this.chatNotSaved(chat);
      if (!channel) {
        // Protect the original before waiting for the settings request's
        // handshake. Only that daemon can negotiate the receipt format.
        try { await this.client.waitForReady(); }
        catch (err) { this.composer.setError(draft, err instanceof Error ? err.message : String(err)); }
        if (ready()) {
          channel = handoff();
          if (!await this.chatRecovery.protect(chat, channel.attempt)) return this.chatNotSaved(chat);
        }
      }
      const current = () => ready() && this.client.connections.peek() === channel?.readyOn;
      const prepared = current() && (!prepare || await prepare());
      if (!channel || !prepared || !current()) {
        if (this.chatRecovery.scope() !== scope || this.draftOccupied(draft, convId)
          || !this.canSaveDraft(draft)) {
          this.chatRecovery.keep(id, "unsent");
          return false;
        }
        this.restoreDraft(draft, origin.restoreText ?? text, origin.restoreAttachments);
        if (replyTo) this.returnReply(convId, replyTo, origin.replyVersion);
        const keys = [`drafts/${storageId(draft)}`, this.attachments.storageKey(draft)];
        void this.persist.flushDrafts(keys).then(saved => { if (saved) this.chatRecovery.retire(id); });
        return false;
      }
      this.clearFailedSends(convId);
      if (!this.signedOutProvider(convId) && this.waitingSends.peek().some(h => h.scope === scope && h.convId === convId)) {
        return this.enqueueHeld(chat);
      }
      const { readyOn, epoch, attempt } = channel;
      const protectedChat: ProtectedChat = { ...chat, readyOn, epoch, prepared: chat,
        attempt: this.isStreaming(convId) ? { id: attempt.queueIfBusy } : attempt };
      return this.deliverNow({ ...d, origin: { ...origin, protectedChat } });
    } finally {
      this.preparingChats.value = this.preparingChats.peek().filter(h => h.id !== id);
      finish();
    }
  }

  private deliverNow({ convId, body, timing, images, origin, idle, reply }: Delivery): Promise<boolean> {
    // The chat with the link down: his bubble shows `sending…` with no Working row, and goes once it's back (F9);
    // to a model not signed in, `waiting for sign-in`, and goes from there once it can (F19).
    if (!idle && convId && (origin.fromChat ?? this.viewOf(convId) === "chat")) {
      // A held Chat send keeps its timing and refusal behavior across view changes.
      origin = { ...origin, fromChat: true };
      if (this.client.status.peek() !== "ready") return this.holdSend(convId, body, images, origin, "link", reply);
      const provider = this.signedOutProvider(convId);
      if (provider) {
        this.ui.toast(`${this.daemon.providers.peek().find((p) => p.id === provider)?.label ?? provider} isn't signed in. Sign in to send it.`, "warning");
        return this.holdSend(convId, body, images, origin, "sign-in", reply);
      }
      // The link can be ready while an earlier send still awaits its ack.
      // Join this chat's backlog so a new tap cannot overtake unsent messages.
      if (!origin.protectedChat) {
        const scope = this.chatRecovery.scope();
        if (!scope || this.heldSends.peek().some(h => h.convId === convId)
          || [...this.savingHolds].some(h => h.scope === scope && h.convId === convId)) {
          return this.holdSend(convId, body, images, origin, "link", reply);
        }
        this.clearFailedSends(convId);
        const id = origin.creationCopy ?? uuid().toLowerCase();
        if (!origin.creationCopy) this.chatRecovery.reserve(id, origin.draftId ?? convId);
        origin = { ...origin, protectedChat: {
          id, convId, scope, text: body, images, origin, replyTo: reply, resume: true, at: Date.now(), order: this.chatRecovery.nextOrder(),
          attempt: this.newChatAttempt(this.isStreaming(convId)), epoch: this.client.deliveryEpoch, readyOn: this.client.connections.peek(),
        } };
      }
    }
    if (idle) return this.queueOps.queueIdle({ convId, text: body, waitTarget: idle.waitTarget, origin, reply, ...(images ? { images } : {}), ...(idle.command ? { command: idle.command } : {}) });
    if (!convId) return this.newConversation(body, this.ui.newChatFolderId.value, images, origin);
    if (this.isStreaming(convId)) {
      // The chat sends like a messaging app: no choice, the bubble shows as delivered.
      return this.queueMessage(convId, body, this.queueOps.timingFor(convId, timing, origin.fromChat), images, origin, reply);
    }
    return this.sendMessage(convId, body, images, origin, reply);
  }

  /**
   * Model settings a new chat from this draft carries on the wire: only the
   * draft's explicit overrides (PAR-277), then the test/e2e pick
   * (`ui.newChatModel`, AGENTS.md: cheapest model).
   */
  captureNewChat(draftId: string): { overrides: DraftConfig; consume: () => void } {
    const pick = this.ui.newChatModel.value;
    const selected = this.generation.configs.peek().get(draftId);
    const overrides = { ...this.generation.wireOverrides(draftId), ...(pick ? { provider: pick.provider, model: pick.model, ...(pick.effort ? { effort: pick.effort } : {}) } : {}) };
    // Configs are immutable. Only consume the particular selection sent:
    // a newer edit (or a late load from storage) belongs to the next chat.
    return { overrides, consume: () => {
      if (selected && this.generation.configs.peek().get(draftId) === selected) this.generation.setDraftConfig(draftId, {});
    } };
  }

  /**
   * Create a conversation without a first message (/goal, /instructions from
   * a draft) with the draft's overrides; opens it if that draft is still shown.
   */
  async createConversation(draftId: string, extra: { title?: string; goalObjective?: string; goalMaxTimeMs?: number } = {}): Promise<string> {
    const convId = newConversationId();
    const navigation = this.ui.navigationRevision;
    const { overrides, consume } = this.captureNewChat(draftId);
    await this.client.request<ConversationCreatedEvent>({
      type: "new_conversation", convId, folderId: this.ui.newChatFolderId.value, ...overrides, ...extra,
    }, { accept: (e) => e.type === "conversation_created" });
    consume();
    if (navigation === this.ui.navigationRevision && this.ui.openConvId.value === null && this.currentDraftId() === draftId) this.openConversation(convId);
    return convId;
  }

  /**
   * Put rejected/edited text and attachments back into a draft without losing
   * what is there (old app `restoreRejected`): the restored text goes first.
   */
  restoreDraft(draftId: string, text: string, attachments: readonly ComposerAttachment[] = []): void {
    const cur = this.drafts.get(draftId);
    // Even an identical replacement is new work. Drop the old receipt
    // marker or a later acknowledgement can erase the returned text.
    if (cur && cur === text) this.voice.keepInsertion(draftId);
    if (!cur || cur === text) this.drafts.recover(draftId, text);
    else if (text) this.drafts.recover(draftId, `${text}\n${cur}`);
    if (attachments.length) this.attachments.restore(draftId, attachments);
  }

  async sendMessage(convId: string, text: string, images?: ImageAttachment[], send: SendOrigin = {}, reply?: MessageQuote): Promise<boolean> {
    const store = this.transcripts.get(convId);
    const startedAt = send.protectedChat?.attempt.startedAt ?? Date.now();
    const chat = send.fromChat ?? this.viewOf(convId) === "chat";
    const directSendId = send.protectedChat ? send.protectedChat.attempt.id : this.client.directSendIds ? uuid().toLowerCase() : undefined;
    const deliveryEpoch = send.protectedChat ? send.protectedChat.epoch : this.client.deliveryEpoch;
    const identity = directSendId ? { directSendId } : {};
    // Held sends already cleared older failures on submit. Draining the
    // backlog must not hide a refusal that arrived after that tap.
    if (chat && !send.protectedChat) this.clearFailedSends(convId);
    const summary = this.sidebar.conversations.value.get(convId);
    store.dispatch({ type: "local_send", text, startedAt, ...identity, ...(summary?.model ? { model: summary.model } : {}), ...(images ? { images } : {}), ...(reply ? { replyTo: reply } : {}) });
    this.haptic("light");
    try {
      if (send.protectedChat?.readyOn !== undefined && !await this.saveReadyChat(send.protectedChat)) {
        store.dispatch({ type: "local_send_failed", startedAt, ...identity });
        return false;
      }
      // Older daemons can acknowledge by starting the turn alone. Once a peer
      // echo claims this timestamp, its stream start cannot confirm our send.
      let peerEcho = false;
      await this.client.request({
        type: "send_message", convId, text, startedAt, ...(directSendId ? { directSendId, acceptAck: true, deliveryEpoch } : {}),
        ...(images?.length ? { images } : {}), ...voiceClips(text, send.restoreAttachments), ...(reply ? { replyTo: reply.id } : {}),
      }, {
        uploadBytes: uploadBytes(send.restoreAttachments),
        beforeWrite: send.protectedChat && (() => this.requireChatConnection(send.protectedChat!)),
        accept: (e) => e.type === "ack",
        resolveOn: (e) => {
          if (directSendId) return hasReceipt(e, convId, directSendId, startedAt);
          if ((e.type !== "streaming_started" && e.type !== "user_message") || e.convId !== convId || e.startedAt !== startedAt) return false;
          if (e.type === "streaming_started") return !peerEcho;
          if (matchesDirectEcho(e, text, images)) return true;
          peerEcho = true;
          return false;
        },
      });
      this.chatRecovery.retire(send.protectedChat?.id, true);
      store.dispatch({ type: "local_send_accepted", startedAt, ...identity });
      this.reportSent(startedAt, text, send);
      return true;
    } catch (err) {
      // Never leave a message looking sent after telling the user it failed.
      store.dispatch({ type: "local_send_failed", startedAt, ...identity });
      const reason = err instanceof Error ? err.message : String(err);
      const busy = /already streaming/i.test(reason);
      if (chat && send.protectedChat && (busy || uncertainDelivery(err)) && this.holdAgain(send.protectedChat, err, !busy)) return true;
      if (chat) this.recordFailedSend({
        id: directSendId ?? `s${startedAt}`, convId, at: startedAt, text, images, reason, ...(reply ? { replyTo: reply } : {}),
        ...(uncertainDelivery(err) ? { unconfirmed: directSendId ? "direct" : "legacy" } : {}),
      }, send);
      else this.failSend(send.draftId ?? convId, send.restoreText ?? text, `Not sent: ${reason}`, {
        send, err, reply, proof: directSendId ? { messageKey: messageKey(convId, directSendId, startedAt) } : undefined,
      });
      return false;
    }
  }

  private reportSent(since: number, text: string, send: SendOrigin, queued = false): void {
    const voice = Object.keys(voiceClips(text, send.restoreAttachments)).length > 0;
    reportSend(this.bridge, { ms: Date.now() - since, ...(queued ? { queued: 1 } : {}), ...(voice ? { voice: 1, ...(this.voice.micMs ? { micMs: this.voice.micMs } : {}) } : {}) });
  }

  async queueMessage(convId: string, text: string, timing: QueueTiming, images?: ImageAttachment[], send: SendOrigin = {}, reply?: MessageQuote): Promise<boolean> {
    const queueId = send.protectedChat?.attempt.id ?? uuid().toLowerCase();
    const deliveryEpoch = send.protectedChat ? send.protectedChat.epoch : this.client.deliveryEpoch;
    const optimistic = { id: queueId, convId, text, timing, source: "daemon" as const, createdAt: Date.now(), ...(images?.length ? { images } : {}), ...(reply ? { replyTo: reply.id } : {}) };
    if (reply) this.queuedReplies.set(queueId, reply);
    // A new send from the chat clears the bubbles of earlier refused ones.
    if (send.fromChat && !send.protectedChat) this.clearFailedSends(convId);
    const controller = send.protectedChat && new AbortController();
    if (controller) this.queueOps.unwritten.set(queueId, { controller, heldId: send.protectedChat!.id });
    this.sidebar.addOptimisticQueue(optimistic);
    this.haptic("light");
    try {
      if (send.protectedChat?.readyOn !== undefined && !await this.saveReadyChat(send.protectedChat, controller?.signal)) {
        this.sidebar.removeQueued(queueId);
        return false;
      }
      await this.client.request({ type: "queue_message", queueId, deliveryEpoch, convId, text, timing, ...(images?.length ? { images } : {}), ...voiceClips(text, send.restoreAttachments), ...(reply ? { replyTo: reply.id } : {}) }, {
        timeoutMs: 20_000,
        uploadBytes: uploadBytes(send.restoreAttachments),
        signal: controller?.signal,
        beforeWrite: send.protectedChat && (() => {
          this.requireChatConnection(send.protectedChat!);
          this.queueOps.unwritten.delete(queueId);
        }),
        accept: (e) => e.type === "ack",
        // Settled by the authoritative snapshot even if the ack is lost.
        resolveOn: (e) => hasReceipt(e, convId, queueId)
          || (e.type === "queue_updated" && !!e.settledQueueIds?.includes(queueId)),
      });
      this.chatRecovery.retire(send.protectedChat?.id, true);
      this.reportSent(optimistic.createdAt, text, send, true);
      return true;
    } catch (err) {
      if (controller?.signal.aborted) return false;
      this.sidebar.removeQueued(queueId);
      const reason = err instanceof Error ? err.message : String(err);
      if (send.fromChat && send.protectedChat && uncertainDelivery(err) && this.holdAgain(send.protectedChat, err, true)) return true;
      if (send.fromChat) {
        this.recordFailedSend({
          id: queueId, convId, at: optimistic.createdAt, text, images, reason, ...(reply ? { replyTo: reply } : {}),
          ...(uncertainDelivery(err) ? { unconfirmed: "queue" } : {}),
        }, send);
        return false;
      }
      this.failQueue(convId, queueId, text, send, err, reply);
      return false;
    } finally {
      this.queueOps.unwritten.delete(queueId);
    }
  }

  async newConversation(text: string, folderId: string | null, images?: ImageAttachment[], send: SendOrigin = {}): Promise<boolean> {
    const startedAt = Date.now();
    const draftId = send.draftId ?? newDraftId(folderId);
    // A prewarmed draft already reserved its conversation id.
    const convId = this.prewarm.takeDraftId(draftId) ?? newConversationId();
    // Only explicit overrides go on the wire; the daemon applies its own defaults (PAR-277).
    const { overrides, consume } = this.captureNewChat(draftId);
    const resolved = this.generation.forDraft(draftId);
    const defaults = { ...resolved, ...overrides };
    const now = Date.now();
    let minOrder = 0;
    for (const c of this.sidebar.conversations.value.values()) if (!c.pinned && (c.folderId ?? null) === folderId && c.sortOrder < minOrder) minOrder = c.sortOrder;
    for (const f of this.sidebar.folders.value.values()) if (!f.pinned && (f.parentId ?? null) === folderId && f.sortOrder < minOrder) minOrder = f.sortOrder;
    const placeholder: ConversationSummary = {
      id: convId, provider: defaults?.provider ?? "anthropic", model: defaults?.model ?? "", effort: defaults?.effort ?? "high", fastMode: defaults?.fastMode ?? false,
      createdAt: now, updatedAt: now, messageCount: 1, title: "pending", marked: false, pinned: false, streaming: true, unread: false,
      sortOrder: minOrder - 1, folderId,
      // A conversation he starts is top-level: a chat from its first frame when the daemon gives
      // listed ones a chat (docs/owner-chat.md; the TUI's optimistic sidebar row does the same).
      ...([...this.sidebar.conversations.value.values()].some((c) => c.ownerChat === true) ? { ownerChat: true as const } : {}),
    };
    const scope = this.chatRecovery.scope() ?? await this.bridge.call("ssh.status").then(daemonScope, () => null);
    if (!scope) {
      this.failSend(draftId, send.restoreText ?? text, "Not sent: waiting for a connection.", { send, err: null });
      return false;
    }
    const id = uuid().toLowerCase();
    const first: ChatSubmission = { id, at: startedAt, text, images, scope, convId, order: this.chatRecovery.nextOrder(),
      creation: { draftId, firstId: id }, origin: { ...send, restoreAttachments: send.restoreAttachments ?? fromImageAttachments(images ?? []) } };
    this.chatRecovery.reserve(id, draftId);
    const watch = this.chatRecovery.watchCreation(first);
    const waiting: FollowUp[] = [];
    this.creating.set(convId, { first, watch, waiting });
    batch(() => {
      this.sidebar.addOptimistic(placeholder);
      this.ui.openConvId.value = convId;
    });
    const store = this.transcripts.get(convId);
    store.dispatch({ type: "local_send", text, startedAt, ...(defaults?.model ? { model: defaults.model } : {}), ...(images ? { images } : {}) });
    store.loading.value = false;
    this.drafts.clear(draftId);
    this.ui.save();
    this.haptic("light");
    let confirmed = false;
    let handedOff = false;
    try {
      if (!await this.chatRecovery.protect(first, { startedAt })) throw Error("Protected storage is unavailable.");
      this.chatRecovery.release(id);
      this.chatRecovery.requireScope(first);
      const created = await this.client.request<ConversationCreatedEvent>({
        type: "new_conversation", convId, title: "pending", folderId,
        ...overrides,
        initialMessage: { text, startedAt, ...(images?.length ? { images } : {}), ...voiceClips(text, first.origin.restoreAttachments) },
      }, { uploadBytes: uploadBytes(first.origin.restoreAttachments), accept: (e) => e.type === "conversation_created", beforeWrite: () => {
        this.chatRecovery.requireScope(first);
        handedOff = true;
      } });
      if (created.convId !== convId) throw Error("The conversation changed.");
      this.chatRecovery.retire(id, true);
      watch.stop();
      watch.release();
      this.retireAfterDraft(convId, [], watch.remove);
      store.dispatch({ type: "local_send_accepted", startedAt });
      this.sidebar.patch(convId, { provider: created.provider, model: created.model, effort: created.effort, fastMode: created.fastMode });
      consume();
      if (this.ui.openConvId.value !== convId) this.client.send({ type: "unsubscribe", convId });
      confirmed = true;
      return true;
    } catch (err) {
      watch.stop();
      const changed = this.chatRecovery.scope() !== scope;
      if (changed) {
        watch.keep();
        this.chatRecovery.keep(id, handedOff ? undefined : "unsent");
        for (const item of waiting) this.chatRecovery.keep(item.id, "unsent");
      }
      batch(() => {
        // The optimistic chat already had its own composer. Bring any follow-up
        // edits back before removing the only way to reach that draft.
        if (!changed) {
          this.voice.recover(convId, draftId);
          for (const item of waiting.toReversed()) this.restoreDraft(convId, item.text, item.attachments);
          this.restoreDraft(draftId, this.drafts.get(convId));
          this.attachments.move(convId, draftId);
        } else this.attachments.clear(convId);
        this.drafts.clear(convId);
        this.sidebar.remove(convId);
        this.transcripts.forget(convId);
        if (this.ui.openConvId.value === convId) {
          this.ui.openConvId.value = null;
          this.ui.newChatFolderId.value = folderId;
          this.ui.save();
        }
      });
      watch.release();
      if (changed) return false;
      const error = `Could not start the chat: ${err instanceof Error ? err.message : String(err)}`;
      this.failSend(draftId, send.restoreText ?? text, error, { send, err, proof: handedOff ? { createdId: convId } : undefined });
      this.chatRecovery.release(id);
      this.retireAfterDraft(draftId, [id, ...waiting.map(item => item.id)], watch.remove);
      return false;
    } finally {
      this.creating.delete(convId);
      for (const item of waiting) item.resolve(confirmed);
    }
  }

  private *restoredPrompts() {
    yield* this.drafts.restoredPrompts();
    yield* this.voice.restoredPrompts();
  }

  /** The daemon saves a new chat and its initial prompt together, before
   * replying. Only a live summary with our reserved id can settle a lost
   * reply. The first edit drops the marker, even if he retypes the same text. */
  private reconcileCreations(update?: ConversationSummary): void {
    for (const [draftId, receipt] of this.restoredPrompts()) {
      if (!("createdId" in receipt) || !this.canSaveDraft(draftId)) continue;
      const row = update ?? this.sidebar.authConversations.peek().get(receipt.createdId);
      if (!row || row.id !== receipt.createdId || !row.messageCount || this.sidebar.isOptimistic(row.id)) continue;
      this.clearRestore(draftId, receipt);
    }
  }

  /** Outside Chat, a failed send lives in the composer alone. Hold only ids
   * from live events that beat the protected draft read, never their payloads. */
  private reconcileMessages(e?: Event): void {
    const waiting = !this.drafts.isLoaded || this.attachments.loadState.peek() !== "ok";
    const failures = this.failedStorage.loadState.peek();
    // Settings can retry a failed read much later. The daemon needn't
    // repeat a receipt that arrived while the phone was locked.
    if (e && (waiting || failures !== "ok")) {
      someReceipt(e, (conv, id, at) => {
        this.earlyMessageKeys.add(messageKey(conv, id, at));
        if (this.earlyMessageKeys.size > EARLY_RECEIPT_LIMIT) this.earlyMessageKeys.delete(this.earlyMessageKeys.values().next().value!);
        return false;
      });
    }
    if (failures === "loading") return;
    for (const [draftId, receipt] of this.restoredPrompts()) {
      if (!("messageKey" in receipt) || !this.canSaveDraft(draftId)) continue;
      if (this.earlyMessageKeys.has(receipt.messageKey)
        || (e && someReceipt(e, (conv, id, at) => messageKey(conv, id, at) === receipt.messageKey))) {
        this.clearRestore(draftId, receipt, e);
      }
    }
    if (!e && !waiting && this.failedStorage.loadState.peek() === "ok") this.earlyMessageKeys.clear();
  }

  private clearRestore(draftId: string, receipt: RestoredPrompt, event?: Event): void {
    const reply = this.restoredReplies.get(receipt)
      ?? ("messageKey" in receipt ? this.drafts.replyForReceipt(draftId, receipt.messageKey) : undefined);
    // A snapshot after a disconnect recreates the queued row. Preserve
    // its original excerpt even when the target is on an older page.
    if (reply && event?.type === "queue_updated" && "messageKey" in receipt) {
      const row = event.messages.find(q => q.replyTo === reply.quote.id && messageKey(q.convId, q.id) === receipt.messageKey);
      if (row) this.queuedReplies.set(row.id, reply.quote);
    }
    if (this.voice.settleOnUndo(draftId, receipt, () => this.clearRestore(draftId, receipt))) return;
    this.drafts.clear(draftId);
    for (const id of receipt.files) this.attachments.remove(draftId, id);
    if (reply) {
      // A scheduled quote was left selected during save. New photos can
      // still be using it even when no new text invalidated the receipt.
      const inUse = reply.selected && (this.attachments.get(draftId).length || this.attachments.importingFor(draftId).peek());
      if (!inUse && "messageKey" in receipt) this.settleReply(draftId, reply.quote, receipt.messageKey);
    }
    if (this.composer.error(draftId) === receipt.error) this.composer.setError(draftId, null);
  }

  /** Queue ids of his queued chat sends and the quotes they reply to (their bubbles show it before the daemon echoes). */
  readonly queuedReplies = new Map<string, MessageQuote>();

  /**
   * Make his next message in `convId` a reply to `msg` (Exocortex docs/owner-chat.md
   * "His replies"): his own message with a chat id, or one the agent sent him.
   * His message the daemon hasn't taken yet answers `That message isn't sent yet.`
   */
  replyTo(convId: string, msg: Msg): boolean {
    const quote = chatQuoteOf(msg);
    if (!quote) {
      if (msg.kind === "user") this.ui.toast("That message isn't sent yet.", "warning");
      return false;
    }
    const next = new Map(this.chatReplies.peek());
    next.set(convId, quote);
    this.drafts.setReturnedReply(convId);
    this.chatReplies.value = next;
    this.haptic("selection");
    return true;
  }

  replyVersion(convId: string): number {
    return this.replyVersions.get(convId) ?? 0;
  }

  /** Drop his reply in `convId` (the reply bar's ×). */
  clearReply(convId: string, mode: "clear" | "rollback" = "clear"): void {
    if (!this.chatReplies.peek().has(convId)) return;
    const next = new Map(this.chatReplies.peek());
    next.delete(convId);
    if (mode !== "rollback") this.replyVersions.set(convId, this.replyVersion(convId) + 1);
    this.drafts.setReturnedReply(convId);
    this.chatReplies.value = next;
  }

  /** The conversation's reply, taken by the send it goes with. */
  private takeReply(convId: string): MessageQuote | undefined {
    const reply = this.chatReplies.peek().get(convId);
    if (reply) this.clearReply(convId);
    return reply;
  }

  /** Return the reply with a refused or pulled-back message unless he picked another meanwhile. */
  restoreReply(convId: string, reply: MessageQuote): void {
    if (this.chatReplies.peek().has(convId)) return;
    const next = new Map(this.chatReplies.peek());
    next.set(convId, reply);
    this.chatReplies.value = next;
  }

  /** Restore the original selection with the returned draft. Ordinary
   * selections remain in memory, including a replacement made meanwhile. */
  returnReply(convId: string, quote: MessageQuote, version?: number, receipt?: string): boolean {
    if (version !== undefined && version !== this.replyVersion(convId)) return false;
    const selected = this.chatReplies.peek().get(convId);
    if (selected && selected !== quote) return false;
    if (!selected) this.restoreReply(convId, quote);
    const scope = this.chatRecovery.scope();
    if (scope) this.drafts.setReturnedReply(convId, {
      scope, quote, ...(receipt ? { receipt, ...(selected ? { selected: true as const } : {}) } : {}),
    });
    return true;
  }

  /** A receipt can beat the startup read or Retry. Retire its stored
   * quote even before the reply bar has been hydrated. */
  private settleReply(id: string, quote: MessageQuote, receipt: string): void {
    const saved = this.drafts.replyForReceipt(id, receipt);
    if (this.chatReplies.peek().get(id) === (saved?.quote ?? quote)) this.clearReply(id);
    else if (saved) this.drafts.setReturnedReply(id);
  }

  private newChatAttempt(queued: boolean): HeldAttempt {
    return queued ? { id: uuid().toLowerCase() }
      : { id: this.client.directSendIds ? uuid().toLowerCase() : undefined, startedAt: Date.now() };
  }

  /** Wait for storage outside the channel writer so other chats and pings
   * can still proceed. Never convert a refused ready send into a live retry. */
  private async saveReadyChat(send: ProtectedChat, signal?: AbortSignal): Promise<boolean> {
    if (!send.prepared) {
      const saved = await this.chatRecovery.protect(send, send.attempt);
      if (signal?.aborted) return false;
      if (!saved) return this.chatNotSaved(send);
      this.chatRecovery.release(send.id);
    }
    this.requireChatConnection(send);
    return true;
  }

  private requireChatConnection(send: ProtectedChat): void {
    this.chatRecovery.requireScope(send);
    if (send.readyOn === undefined) return;
    if (this.client.status.peek() !== "ready" || this.client.connections.peek() !== send.readyOn) throw Error("The connection changed.");
    if (this.signedOutProvider(send.convId)) throw Error("The provider signed out.");
  }

  private draftOccupied(draft: string, convId: string): boolean {
    return !!this.drafts.get(draft) || this.attachments.get(draft).length > 0 || this.attachments.importingFor(draft).peek() > 0
      || this.chatReplies.peek().has(convId) || this.voice.phaseFor(draft) !== "idle"
      || (this.ui.openConvId.peek() === convId && this.ui.composerComposing.peek());
  }

  private chatNotSaved(send: ChatSubmission): false {
    const { id, convId, scope, origin, text, images, replyTo: reply, at } = send;
    const draft = origin.draftId ?? convId;
    if (this.chatRecovery.scope() !== scope) this.chatRecovery.keep(id, "unsent");
    else if (this.draftOccupied(draft, convId)) {
      // Archive separately, leaving the old disk draft in place until safe.
      this.recordFailedSend({ id, at, convId, text, images, replyTo: reply,
        reason: "Protected storage is unavailable." }, origin, id);
    } else {
      this.failSend(draft, origin.restoreText ?? text, "Message not sent. Protected storage is unavailable.", { send: origin, reply, err: null });
      this.chatRecovery.retire(id);
    }
    return false;
  }

  /**
   * Hold a chat send while the link is down (F9): it is sent once the client
   * is ready again, its start that moment, so Working and the reply's time
   * leave the outage out.
   */
  private async holdSend(convId: string, text: string, images: ImageAttachment[] | undefined, origin: SendOrigin, waitingFor: HeldSend["waitingFor"], reply?: MessageQuote): Promise<boolean> {
    if (origin.protectedChat?.prepared) return this.enqueueHeld({ ...origin.protectedChat.prepared, waitingFor });
    const id = origin.creationCopy ?? uuid().toLowerCase();
    const draft = origin.draftId ?? convId;
    if (!origin.creationCopy) this.chatRecovery.reserve(id, draft);
    const scope = this.chatRecovery.scope() ?? await this.bridge.call("ssh.status").then(daemonScope, () => null);
    if (!scope) {
      this.failSend(draft, origin.restoreText ?? text, "Not sent: waiting for a connection.", { send: origin, reply, err: null });
      this.chatRecovery.release(id);
      return false;
    }
    this.clearFailedSends(convId);
    const held: HeldSend = { id, scope, order: this.chatRecovery.nextOrder(), convId, at: Date.now(), resume: true,
      text, ...(images?.length ? { images } : {}), origin, waitingFor, ...(reply ? { replyTo: reply } : {}) };
    this.savingHolds.add(held);
    try {
      if (!await this.chatRecovery.protect(held)) return this.chatNotSaved(held);
      this.chatRecovery.release(id);
      return this.enqueueHeld(held);
    } finally {
      this.savingHolds.delete(held);
    }
  }

  private enqueueHeld(held: HeldSend): true {
    this.haptic("light");
    return this.hold(held);
  }

  /** Sends go in the order they were made, also one that comes back. */
  private hold(held: HeldSend): true {
    this.waitingSends.value = [...this.waitingSends.peek(), held].sort((a, b) => a.order - b.order);
    // Retried when the link, a sign-in or a conversation's model changes.
    this.heldWatch ??= effect(() => {
      void this.client.status.value;
      void this.daemon.authByProvider.value;
      void this.sidebar.conversations.value;
      if (this.heldSends.value.length) queueMicrotask(() => this.flushHeldSends());
    });
    return true;
  }

  /**
   * The link dropped between a send and its answer, or the chat turned out to
   * be busy: back in line, `sending…`, until the daemon answers. `same` keeps
   * the identity of a copy that may have arrived; to a busy chat it goes as a
   * queue entry.
   */
  private holdAgain(send: ProtectedChat, err: unknown, same: boolean): boolean {
    const { readyOn, prepared, attempt, epoch, ...chat } = send;
    if (same && !attempt.id) return false;
    const timeout = err instanceof RequestTimeoutError;
    const on = this.client.connections.peek();
    if (timeout) setTimeout(() => this.flushHeldSends(), RESEND_AFTER_TIMEOUT_MS + 50);
    return this.hold({ ...chat, waitingFor: "link", 
      ...(same ? { attempt, epoch } : { attempt: this.newChatAttempt(true), epoch: this.client.deliveryEpoch }),
      ...(timeout ? { rest: { on, until: Date.now() + RESEND_AFTER_TIMEOUT_MS } } : {}) });
  }

  /** An unfinished send of an earlier page (state/chat-recovery.ts). */
  resumeHeld(send: Omit<HeldSend, "waitingFor" | "order">): void {
    this.hold({ ...send, resume: true, order: this.chatRecovery.nextOrder(), waitingFor: "link" });
  }

  /** The daemon has it, or he took it back. */
  dropHeld(id: string): void {
    if (this.waitingSends.peek().some((h) => h.id === id)) this.waitingSends.value = this.waitingSends.peek().filter((h) => h.id !== id);
  }

  /** The conversation's provider when the daemon says it isn't signed in, else null. */
  private signedOutProvider(convId: string): string | null {
    const auth = this.daemon.authByProvider.peek();
    const provider = this.sidebar.conversations.peek().get(convId)?.provider;
    return auth && provider && auth[provider] === false ? provider : null;
  }

  private retryHeldWrite(): void {
    if (!this.blockedHolds.peek().size) return;
    this.blockedHolds.value = new Set();
    this.flushHeldSends();
  }

  private readonly flushing = new Set<string>();

  /** Preserve order within a chat. Two chats can progress independently
   * without serializing the whole offline photo backlog into memory. */
  private flushHeldSends(): void {
    if (this.client.status.peek() !== "ready" || this.flushing.size >= 2) return;
    const scope = this.chatRecovery.scope();
    const blocked = new Set(this.preparingChats.peek().filter(h => h.scope === scope).map(h => h.convId));
    for (const next of this.heldSends.peek()) {
      if (this.flushing.has(next.convId) || blocked.has(next.convId) || this.signedOutProvider(next.convId)) continue;
      if (this.blockedHolds.peek().has(next.id)
        || (next.rest && next.rest.on === this.client.connections.peek() && Date.now() < next.rest.until)) {
        blocked.add(next.convId);
        continue;
      }
      this.flushing.add(next.convId);
      void this.flushHeldSend(next).finally(() => {
        this.flushing.delete(next.convId);
        this.flushHeldSends();
      });
      if (this.flushing.size >= 2) break;
    }
  }

  private async flushHeldSend(next: HeldSend): Promise<void> {
    // The receipt must be durable before native can see this send. Keep
    // the bubble in the backlog so a newer tap cannot overtake it, and
    // leave the channel free for pings while protected storage waits.
    const connection = this.client.connections.peek();
    const prior = next.attempt;
    const epoch = prior ? next.epoch : this.client.deliveryEpoch;
    const queued = prior ? prior.startedAt === undefined : this.isStreaming(next.convId);
    const attempt = prior ?? this.newChatAttempt(queued);
    const saved = await this.chatRecovery.protect(next, attempt);
    if (!saved || this.client.status.peek() !== "ready" || connection !== this.client.connections.peek()
      || this.chatRecovery.scope() !== next.scope || this.signedOutProvider(next.convId)
      || (!prior && queued !== this.isStreaming(next.convId))) {
      if (!prior) void this.chatRecovery.protect(next);
      if (saved) return;
      const alreadyBlocked = this.blockedHolds.peek().size;
      this.blockedHolds.value = new Set(this.blockedHolds.peek()).add(next.id);
      if (!alreadyBlocked) this.ui.toast("Message waiting. Protected storage is unavailable.", "warning", 6000);
      return;
    }
    if (!this.waitingSends.peek().includes(next)) return; // its receipt came meanwhile
    this.waitingSends.value = this.waitingSends.peek().filter((send) => send !== next);
    const { waitingFor, rest, ...chat } = next;
    const origin = { ...next.origin, fromChat: true, protectedChat: { ...chat, attempt, epoch } };
    if (queued) await this.queueMessage(next.convId, next.text, this.queueOps.timingFor(next.convId, undefined, true), next.images, origin, next.replyTo);
    else await this.sendMessage(next.convId, next.text, next.images, origin, next.replyTo);
  }

  /** Restore the original message only to an empty composer. Keep the bubble until the next send or a receipt. */
  private recordFailedSend(f: Omit<FailedSend, "restored">, send: SendOrigin, withheldId?: string): void {
    if (send.protectedChat && this.chatRecovery.scope() !== send.protectedChat.scope) {
      this.chatRecovery.keep(send.protectedChat.id);
      return;
    }
    const draftId = send.draftId ?? f.convId;
    // A new reply or dictation owns the composer even before its first
    // character arrives. An old caption must not go to the new target.
    const restored = !withheldId && !this.drafts.get(draftId) && !this.chatReplies.peek().has(f.convId)
      && this.voice.phaseFor(draftId) === "idle";
    if (restored) {
      this.drafts.recover(draftId, send.restoreText ?? f.text, f.unconfirmed ? f.id : undefined);
      if (send.restoreAttachments?.length) {
        this.attachments.restore(draftId, send.restoreAttachments);
        if (f.unconfirmed) f.restoredFiles = send.restoreAttachments.map(a => a.id);
      }
      if (f.replyTo) this.returnReply(f.convId, f.replyTo, send.replyVersion, f.unconfirmed ? f.id : undefined);
    }
    const { images, ...rest } = f;
    const heldId = send.protectedChat?.id ?? withheldId;
    const failed: FailedSend = { ...rest, restored, ...(heldId ? { heldId } : {}) };
    if (images?.length) {
      // Legacy send ids are clock-based, so give each photo record its own key.
      failed.photoId = uuid();
      failed.images = images;
      void this.persist.setJSON(photoKey(failed.photoId), { convId: f.convId, id: f.id, at: f.at, images } satisfies SavedPhotos);
    }
    this.failedSends.value = [...this.failedSends.peek(), failed];
    this.saveFailedSends();
    this.notifyHaptic("error");
  }

  private reconcileFailedSends(e?: Event): void {
    const failures = this.failedSends.peek();
    const keep = failures.filter(f => {
      if (!f.unconfirmed || f.unconfirmed === "legacy") return true;
      const at = f.unconfirmed === "direct" ? f.at : undefined;
      const confirmed = e ? hasReceipt(e, f.convId, f.id, at)
        : this.earlyReceipts.has(f) || this.earlyMessageKeys.has(messageKey(f.convId, f.id, at));
      if (!confirmed) return true;
      if (f.restored && (!this.drafts.canSave(f.convId) || (f.restoredFiles?.length && !this.attachments.canSave(f.convId)))) {
        this.earlyReceipts.add(f);
        return true;
      }
      // An edit, even one that reproduces the same caption, owns the draft.
      if (f.restored) {
        const clear = () => {
          this.drafts.clear(f.convId);
          for (const id of f.restoredFiles ?? []) this.attachments.remove(f.convId, id);
          if (f.replyTo) this.settleReply(f.convId, f.replyTo, f.id);
        };
        if (this.drafts.restoredFrom(f.convId) === f.id) clear();
        else this.voice.settleOnUndo(f.convId, f.id, clear);
      }
      this.removeFailedPhotos(f);
      return false;
    });
    if (keep.length !== failures.length) {
      this.failedSends.value = keep;
      this.saveFailedSends();
    }
  }

  /** An absent key on the first paint can also be a read failure. Check
   * the protected list after paint before allowing a new refusal to replace
   * the only copy of another chat's caption. */
  private async loadFailedSends(): Promise<void> {
    this.failedStorage.loadState.value = "loading";
    try {
      const rows = (await this.persist.readProtected(FAILED_SENDS_KEY))[FAILED_SENDS_KEY];
      if (rows !== undefined && !Array.isArray(rows)) throw Error("Saved messages could not be read.");
      this.mergeFailedSends(rows ?? []);
    } catch {
      this.failedStorage.loadState.value = "failed";
    }
  }

  private mergeFailedSends(saved: FailedSend[]): void {
    if (this.failedStorage.loadState.peek() === "ok") return;
    // Filtering a damaged row would authorize the next refusal to erase
    // that caption. Keep new refusals in memory until the read succeeds.
    if (saved.some(f => typeof f?.at !== "number" || typeof f.convId !== "string" || typeof f.id !== "string"
      || typeof f.text !== "string" || typeof f.reason !== "string" || typeof f.restored !== "boolean"
      || (f.photoId !== undefined && typeof f.photoId !== "string")
      || (f.restoredFiles !== undefined && !Array.isArray(f.restoredFiles)))) {
      this.failedStorage.loadState.value = "failed";
      return;
    }
    const kept = saved.filter(f => {
      if (!this.deferredClears.has(f.convId)) return true;
      this.removeFailedPhotos(f);
      return false;
    });
    if (kept.length) this.failedSends.value = [...kept, ...this.failedSends.peek()];
    this.failedStorage.loadState.value = "ok";
    this.deferredClears.clear();
    if (this.deferredFailures || kept.length !== saved.length) this.saveFailedSends();
    this.deferredFailures = false;
  }

  private clearFailedSends(convId: string): void {
    if (this.failedStorage.loadState.peek() !== "ok") this.deferredClears.add(convId);
    if (!this.failedSends.peek().some((f) => f.convId === convId)) return;
    this.failedSends.value = this.failedSends.peek().filter(f => {
      if (f.convId !== convId) return true;
      this.removeFailedPhotos(f);
      return false;
    });
    this.saveFailedSends();
  }

  private removeFailedPhotos(f: FailedSend): void {
    if (f.photoId) void this.persist.remove(photoKey(f.photoId));
    this.chatRecovery.retire(f.heldId);
  }

  /** Refill the bubbles after the protected drafts load, one message at a
   * time. A receipt or the next send can retire a bubble during the read.
   * Never attach these photos to the composer or put them in the outbox. */
  private async loadFailedPhotos(): Promise<void> {
    for (const f of this.failedSends.peek()) {
      if (!f.photoId || f.images?.length || !this.failedSends.peek().includes(f)) continue;
      const saved = await this.persist.getJSON<SavedPhotos>(photoKey(f.photoId));
      if (!saved || saved.convId !== f.convId || saved.id !== f.id || saved.at !== f.at
        || !Array.isArray(saved.images) || !saved.images.length || !this.failedSends.peek().includes(f)
        || !saved.images.every(img => typeof img?.base64 === "string" && img.base64 && typeof img.mediaType === "string")) continue;
      // Keep the object referenced by any early receipt.
      f.images = saved.images;
      this.failedSends.value = [...this.failedSends.peek()];
    }
    this.readingFailedPhotos.value = false;
  }

  /** Keep the first-paint index small, even for a photo-only send. */
  private saveFailedSends(): void {
    if (this.failedStorage.loadState.peek() !== "ok") {
      this.deferredFailures = true;
      return;
    }
    void this.persist.setJSON(FAILED_SENDS_KEY, this.failedSends.peek().map(({ images: _i, ...f }) => f))
      .then(() => this.retireArchivedHolds());
  }

  private retireArchivedHolds(): void {
    if (this.failedStorage.loadState.peek() !== "ok" || this.persist.isScheduled(FAILED_SENDS_KEY)) return;
    for (const f of this.failedSends.peek()) {
      if (f.heldId && (!f.photoId || (f.images?.length && !this.persist.isScheduled(photoKey(f.photoId))))) {
        this.chatRecovery.retire(f.heldId);
      }
    }
  }

  failQueue(convId: string, queueId: string, text: string, send: SendOrigin, err: unknown, reply?: MessageQuote): void {
    const message = `Not queued: ${err instanceof Error ? err.message : String(err)}`;
    this.failSend(send.draftId ?? convId, send.restoreText ?? text, message, {
      send, err, reply, proof: { messageKey: messageKey(convId, queueId) },
    });
  }

  failSend(draftId: string, text: string, message: string, recovery?: {
    send: SendOrigin; err: unknown; proof?: { createdId: string } | { messageKey: string }; reply?: MessageQuote;
  }): void {
    const { send, err, proof, reply } = recovery ?? {};
    const automatic = proof && uncertainDelivery(err) && !this.drafts.get(draftId);
    const selected = !!reply && this.chatReplies.peek().get(draftId) === reply;
    this.restoreDraft(draftId, text, send?.restoreAttachments);
    const returned = reply && this.returnReply(draftId, reply, send?.replyVersion,
      automatic && "messageKey" in proof ? proof.messageKey : undefined);
    if (automatic) {
      const receipt = { ...proof, files: send?.restoreAttachments?.map(a => a.id) ?? [], error: message };
      this.drafts.set(draftId, this.drafts.get(draftId), receipt);
      if (reply && returned) this.restoredReplies.set(receipt, { quote: reply, selected });
    }
    this.composer.setError(draftId, message);
    if (draftId !== this.currentDraftId()) this.ui.toast(message, "error");
  }

  /** Stop the visible turn (state/turns.ts: expectedStartedAt, 12 s, one at a time). */
  abort(convId: string): Promise<void> {
    return this.turns.stop(convId);
  }

  /** A "✗ …" notice in the open chat's transcript (TUI pushSystemMessage), or a toast without one. */
  private noticeSeq = 0;
  notice(text: string, color: "error" | "warning", id = `${Date.now()}:${text}`): void {
    const open = this.ui.openConvId.value;
    const store = open ? this.transcripts.peek(open) : undefined;
    if (store && this.ui.page.value === "chat") store.dispatch({ type: "local_notice", text, color, id });
    else this.ui.toast(text.replace(/^✗ /, ""), color);
  }

  // ── shell helpers ─────────────────────────────────────────────────

  haptic(style: "light" | "medium" | "heavy" | "soft" | "rigid" | "selection", intensity?: number): void {
    if (!this.settings.value.value.haptics) return;
    if (style === "selection") this.bridge.send("haptics.selection");
    else this.bridge.send("haptics.impact", { style, ...(intensity !== undefined ? { intensity } : {}) });
  }

  notifyHaptic(kind: "success" | "warning" | "error"): void {
    if (this.settings.value.value.haptics) this.bridge.send("haptics.notification", { kind });
  }

  copy(text: string): void {
    this.bridge.send("clipboard.writeText", { text });
    this.haptic("selection"); // PAR-345: copied = selection
    this.ui.toast("Copied");
  }

  openExternal(url: string): void {
    void this.bridge.call("shell.openURL", { url }).catch(() => window.open(url, "_blank", "noopener"));
  }

  dispose(): void {
    this.cancelOfflineOpen?.();
    for (const d of this.disposers.splice(0)) d();
    this.heldWatch?.();
    this.sidebarActions.dispose();
    this.voice.dispose();
    this.voiceNotes.stop();
    this.images.dispose();
    this.client.stop();
    this.updates.stop();
    this.ops.dispose();
  }
}
