import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  LspCodeAction,
  LspDiagnostic,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspPosition,
  LspPrepareRenameResult,
  LspRange,
  LspServerCapabilities,
  LspSymbolInformation,
  LspTextEdit,
  LspWorkspaceEdit,
} from "./types.js";
import {
  canonicalizePath,
  canonicalPathToUri,
  listProjectGleamFiles,
  pathToUri,
  uriToPath,
} from "./workspace.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export interface DocumentSnapshot {
  uri: string;
  path: string;
  version: number;
  content: string;
  workspaceRevision: number;
}

interface FileStatStamp {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
}

interface OpenDocumentState {
  uri: string;
  path: string;
  version: number;
  content: string;
  stat: FileStatStamp | undefined;
}

// Files modified within this window are always re-read so coarse-mtime filesystems
// or rapid back-to-back writes never slip past the stat cache (Git's racily-clean rule).
const STAT_RACE_WINDOW_NS = 2_000_000_000n;

function readFileStatStamp(filePath: string): FileStatStamp | undefined {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    return {
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      size: st.size,
      ino: st.ino,
    };
  } catch {
    return undefined;
  }
}

function isStatCacheClean(prev: FileStatStamp | undefined, curr: FileStatStamp | undefined): boolean {
  if (!prev || !curr) return false;
  if (
    prev.mtimeNs !== curr.mtimeNs ||
    prev.ctimeNs !== curr.ctimeNs ||
    prev.size !== curr.size ||
    prev.ino !== curr.ino
  ) {
    return false;
  }
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  return nowNs - curr.mtimeNs > STAT_RACE_WINDOW_NS;
}

interface PublishedDiagnosticsState {
  version: number | undefined;
  diagnostics: LspDiagnostic[];
}

export interface FrameParseResult {
  messages: JsonRpcMessage[];
  errors: string[];
}

/**
 * Byte-accurate JSON-RPC Content-Length frame parser for LSP stdio streams.
 * Uses Buffer slicing rather than string slicing so multibyte UTF-8 payloads
 * never misalign frame boundaries, and isolates JSON errors per frame so one
 * corrupt message never drops sibling frames in the same chunk.
 */
export class LspFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): JsonRpcMessage[] {
    return this.pushDetailed(chunk).messages;
  }

  pushDetailed(chunk: Buffer): FrameParseResult {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: JsonRpcMessage[] = [];
    const errors: string[] = [];

    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        break;
      }

      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      let contentLength = -1;
      for (const line of headerText.split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        if (key === "content-length") {
          const val = line.slice(colon + 1).trim();
          if (/^\d+$/.test(val)) {
            const parsed = Number.parseInt(val, 10);
            if (Number.isSafeInteger(parsed) && parsed >= 0) {
              contentLength = parsed;
            }
          }
        }
      }

      if (contentLength < 0) {
        errors.push(`Malformed LSP header without valid Content-Length`);
        this.buffer =
          headerEnd + 4 >= this.buffer.length
            ? Buffer.alloc(0)
            : this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) {
        break;
      }

      const bodyBytes = this.buffer.subarray(bodyStart, bodyEnd);
      this.buffer = bodyEnd === this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(bodyEnd);

      try {
        const parsed = JSON.parse(bodyBytes.toString("utf8")) as JsonRpcMessage;
        messages.push(parsed);
      } catch (err) {
        errors.push(`Invalid JSON in LSP frame: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { messages, errors };
  }
}

export function encodeLspMessage(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

export interface GleamLspClientOptions {
  gleamBin: string;
  root: string;
  requestTimeoutMs?: number;
}

export class GleamLspClient {
  readonly root: string;
  readonly gleamBin: string;
  private readonly requestTimeoutMs: number;
  private process: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private restartPromise: Promise<void> | null = null;
  private generation = 0;
  private initialized = false;
  private parser = new LspFrameParser();
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private openDocs = new Map<string, OpenDocumentState>();
  private knownWorkspaceUris = new Set<string>();
  private publishedDiagnostics = new Map<string, PublishedDiagnosticsState>();
  private serverCapabilities: LspServerCapabilities = {};
  private warmedUp = false;
  private closing = false;
  private stderrLines: string[] = [];
  private revision = 0;
  private configFingerprint: string | undefined;
  private configFileStamps = new Map<string, { stamp: FileStatStamp | undefined; content: string }>();
  private lockTail: Promise<void> = Promise.resolve();

  constructor(options: GleamLspClientOptions) {
    this.root = canonicalizePath(options.root);
    this.gleamBin = options.gleamBin;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  get capabilities(): LspServerCapabilities {
    return this.serverCapabilities;
  }

  get openDocumentCount(): number {
    return this.openDocs.size;
  }

  get workspaceRevision(): number {
    return this.revision;
  }

  isRunning(): boolean {
    return this.process !== null && this.process.exitCode === null && !this.process.killed;
  }

  isReady(): boolean {
    return this.isRunning() && this.initialized;
  }

  hasCapability(key: keyof LspServerCapabilities): boolean {
    const val = this.serverCapabilities[key];
    return val !== undefined && val !== false && val !== null;
  }

  /**
   * Serialize operations that mutate workspace files or require a consistent
   * multi-step read-compute-write sequence against this Gleam project.
   */
  async withWorkspaceLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getDocumentSnapshot(absolutePath: string, options?: { alreadyCanonical?: boolean }): DocumentSnapshot | undefined {
    const uri = options?.alreadyCanonical
      ? canonicalPathToUri(absolutePath)
      : pathToUri(absolutePath);
    const state = this.openDocs.get(uri);
    if (!state) return undefined;
    return {
      uri: state.uri,
      path: state.path,
      version: state.version,
      content: state.content,
      workspaceRevision: this.revision,
    };
  }

  getOpenDocumentContent(canonPath: string): string | undefined {
    return this.openDocs.get(canonicalPathToUri(canonPath))?.content;
  }

  getAllDocumentSnapshots(): Map<string, DocumentSnapshot> {
    const snapshots = new Map<string, DocumentSnapshot>();
    for (const state of this.openDocs.values()) {
      snapshots.set(state.path, {
        uri: state.uri,
        path: state.path,
        version: state.version,
        content: state.content,
        workspaceRevision: this.revision,
      });
    }
    return snapshots;
  }

  getCachedDiagnostics(filePath: string): LspDiagnostic[] {
    const uri = pathToUri(filePath);
    const entry = this.publishedDiagnostics.get(uri);
    if (!entry) return [];
    const doc = this.openDocs.get(uri);
    if (entry.version !== undefined && doc && entry.version !== doc.version) {
      return [];
    }
    return entry.diagnostics;
  }

  async ensureStarted(): Promise<void> {
    if (this.isReady() && this.startPromise === null) {
      return;
    }
    if (this.startPromise !== null) {
      return this.startPromise;
    }
    const promise = this.startInternal();
    this.startPromise = promise;
    try {
      await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  private readConfigFingerprint(): string {
    const parts: string[] = [];
    for (const name of ["gleam.toml", "manifest.toml"]) {
      const p = path.join(this.root, name);
      const stamp = readFileStatStamp(p);
      const cached = this.configFileStamps.get(name);
      if (stamp && cached && isStatCacheClean(cached.stamp, stamp)) {
        parts.push(`${name}:${cached.content}`);
        continue;
      }
      if (!stamp) {
        this.configFileStamps.set(name, { stamp: undefined, content: "<missing>" });
        parts.push(`${name}:<missing>`);
        continue;
      }
      try {
        const content = fs.readFileSync(p, "utf8");
        this.configFileStamps.set(name, { stamp, content });
        parts.push(`${name}:${content}`);
      } catch {
        this.configFileStamps.set(name, { stamp: undefined, content: "<missing>" });
        parts.push(`${name}:<missing>`);
      }
    }
    return parts.join("\n---\n");
  }

  private async startInternal(): Promise<void> {
    const myGen = ++this.generation;
    this.closing = false;
    this.initialized = false;
    this.parser = new LspFrameParser();
    this.openDocs.clear();
    this.configFileStamps.clear();
    this.knownWorkspaceUris = new Set(
      listProjectGleamFiles(this.root).map((f) => canonicalPathToUri(f)),
    );
    this.publishedDiagnostics.clear();
    this.serverCapabilities = {};
    this.warmedUp = false;
    this.stderrLines = [];
    this.configFingerprint = this.readConfigFingerprint();
    this.revision += 1;

    const child = spawn(this.gleamBin, ["lsp"], {
      cwd: this.root,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        NO_COLOR: "1",
      },
    });
    this.process = child;

    // Prevent unhandled EPIPE errors from crashing the MCP server if child dies mid-write.
    child.stdin.on("error", (err) => {
      if (this.generation === myGen) {
        this.recordStderr(`stdin error: ${err.message}`);
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.generation !== myGen) return;
      const { messages, errors } = this.parser.pushDetailed(chunk);
      for (const e of errors) {
        this.recordStderr(e);
      }
      for (const msg of messages) {
        try {
          this.handleMessage(msg, myGen);
        } catch (err) {
          this.recordStderr(
            `Message handler error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (this.generation === myGen) {
        this.recordStderr(chunk.toString("utf8"));
      }
    });

    const spawnError = new Promise<never>((_, reject) => {
      child.once("error", (err) => {
        reject(new Error(`Failed to spawn ${this.gleamBin} lsp: ${err.message}`));
      });
    });

    child.once("exit", (code, signal) => {
      // Only touch instance state if this exit belongs to the currently active child.
      if (this.generation !== myGen || this.process !== child) {
        return;
      }
      this.process = null;
      this.initialized = false;
      this.openDocs.clear();
      this.publishedDiagnostics.clear();
      this.serverCapabilities = {};
      this.warmedUp = false;
      this.revision += 1;

      const detail =
        this.stderrLines.length > 0 ? ` (${this.stderrLines.slice(-3).join(" | ")})` : "";
      const err = new Error(
        `gleam lsp exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail}`,
      );
      this.rejectAllPending(this.closing ? new Error("gleam lsp closed") : err);
    });

    const rootUri = pathToUri(this.root);
    try {
      const initResult = (await Promise.race([
        this.sendRequestInternal(
          "initialize",
          {
            processId: process.pid,
            rootPath: this.root,
            rootUri,
            workspaceFolders: [{ uri: rootUri, name: path.basename(this.root) }],
            capabilities: {
              textDocument: {
                synchronization: {
                  dynamicRegistration: false,
                  willSave: false,
                  willSaveWaitUntil: false,
                  didSave: true,
                },
                definition: {
                  dynamicRegistration: false,
                  linkSupport: true,
                },
                typeDefinition: {
                  dynamicRegistration: false,
                  linkSupport: true,
                },
                references: {
                  dynamicRegistration: false,
                },
                documentSymbol: {
                  dynamicRegistration: false,
                  hierarchicalDocumentSymbolSupport: true,
                },
                hover: {
                  dynamicRegistration: false,
                  contentFormat: ["markdown", "plaintext"],
                },
                rename: {
                  dynamicRegistration: false,
                  prepareSupport: true,
                },
                codeAction: {
                  dynamicRegistration: false,
                  codeActionLiteralSupport: {
                    codeActionKind: {
                      valueSet: [
                        "quickfix",
                        "refactor",
                        "refactor.extract",
                        "refactor.inline",
                        "refactor.rewrite",
                        "source",
                        "source.organizeImports",
                      ],
                    },
                  },
                },
                formatting: {
                  dynamicRegistration: false,
                },
                diagnostic: {
                  dynamicRegistration: false,
                },
                publishDiagnostics: {
                  relatedInformation: true,
                  versionSupport: true,
                },
              },
              workspace: {
                workspaceFolders: true,
                // We explicitly do not execute server-initiated edits behind the user's back.
                applyEdit: false,
                workspaceEdit: {
                  documentChanges: true,
                },
                symbol: {
                  dynamicRegistration: false,
                },
              },
              window: {
                workDoneProgress: true,
              },
            },
          },
          this.requestTimeoutMs,
          myGen,
        ),
        spawnError,
      ])) as { capabilities?: LspServerCapabilities } | null;

      if (this.generation !== myGen || this.closing) {
        throw new Error("gleam lsp closed during initialization");
      }

      this.serverCapabilities = initResult?.capabilities ?? {};
      this.sendNotification("initialized", {});
      this.initialized = true;
    } catch (err) {
      await this.terminateChild(child, myGen);
      throw err;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  private async terminateChild(
    child: ChildProcessWithoutNullStreams,
    gen: number,
  ): Promise<void> {
    if (this.generation === gen && this.process === child) {
      this.process = null;
      this.initialized = false;
      this.openDocs.clear();
      this.publishedDiagnostics.clear();
      this.serverCapabilities = {};
      this.warmedUp = false;
      this.rejectAllPending(new Error("gleam lsp terminated"));
    }

    if (child.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        resolve();
      }, 500);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  private recordStderr(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.stderrLines.push(trimmed);
    if (this.stderrLines.length > 20) {
      this.stderrLines.shift();
    }
  }

  private handleMessage(msg: JsonRpcMessage, msgGen: number): void {
    if (this.generation !== msgGen) return;

    // Response to a client->server request.
    if (msg.id !== undefined && msg.method === undefined) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pending.get(numericId);
      if (!pending) return;
      this.pending.delete(numericId);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(
          new Error(`LSP ${pending.method} failed (${msg.error.code}): ${msg.error.message}`),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server->client request: handle supported requests individually, return -32601 for others.
    if (msg.id !== undefined && msg.method !== undefined) {
      if (
        msg.method === "window/workDoneProgress/create" ||
        msg.method === "client/registerCapability" ||
        msg.method === "client/unregisterCapability"
      ) {
        this.writeRaw({ jsonrpc: "2.0", id: msg.id, result: null });
      } else if (msg.method === "workspace/applyEdit") {
        this.writeRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            applied: false,
            failureReason: "gleam-mcp does not accept server-initiated workspace edits",
          },
        });
      } else {
        this.writeRaw({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32601,
            message: `Unsupported client request: ${msg.method}`,
          },
        });
      }
      return;
    }

    // Server->client notification.
    if (
      msg.method === "textDocument/publishDiagnostics" &&
      msg.params &&
      typeof msg.params === "object"
    ) {
      const params = msg.params as {
        uri?: string;
        version?: number;
        diagnostics?: LspDiagnostic[];
      };
      if (typeof params.uri === "string" && Array.isArray(params.diagnostics)) {
        const canonicalUri = pathToUri(uriToPath(params.uri));
        const version = typeof params.version === "number" ? params.version : undefined;
        this.publishedDiagnostics.set(canonicalUri, {
          version,
          diagnostics: params.diagnostics,
        });
      }
    }
  }

  private writeRaw(payload: unknown): void {
    if (!this.process || this.process.stdin.destroyed || this.process.exitCode !== null) {
      throw new Error("gleam lsp stdin is not writable");
    }
    this.process.stdin.write(encodeLspMessage(payload));
  }

  private sendNotification(method: string, params: unknown): void {
    this.writeRaw({
      jsonrpc: "2.0",
      method,
      params,
    });
  }

  private sendRequest(
    method: string,
    params: unknown,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<unknown> {
    if (!this.isReady()) {
      return Promise.reject(new Error(`gleam lsp is not initialized (cannot send ${method})`));
    }
    return this.sendRequestInternal(method, params, timeoutMs, this.generation);
  }

  private sendRequestInternal(
    method: string,
    params: unknown,
    timeoutMs: number,
    expectedGen: number,
  ): Promise<unknown> {
    if (!this.process || this.process.exitCode !== null || this.generation !== expectedGen) {
      return Promise.reject(new Error(`gleam lsp is not running (cannot send ${method})`));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeRaw({
          jsonrpc: "2.0",
          id,
          method,
          params,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Synchronize a single .gleam file from disk into gleam lsp's in-memory buffer.
   * Opening at least one file also triggers gleam lsp's lazy initial compilation.
   */
  async syncFile(
    absolutePath: string,
    options?: { alreadyCanonical?: boolean },
  ): Promise<DocumentSnapshot> {
    await this.ensureStarted();
    const canonPath = options?.alreadyCanonical ? absolutePath : canonicalizePath(absolutePath);
    return this.syncFileInternal(canonPath);
  }

  private syncFileInternal(canonPath: string): DocumentSnapshot {
    const uri = canonicalPathToUri(canonPath);
    const existing = this.openDocs.get(uri);
    const currentStamp = readFileStatStamp(canonPath);

    if (existing && isStatCacheClean(existing.stat, currentStamp)) {
      return {
        uri: existing.uri,
        path: existing.path,
        version: existing.version,
        content: existing.content,
        workspaceRevision: this.revision,
      };
    }

    const diskContent = fs.readFileSync(canonPath, "utf8");

    if (!existing) {
      const state: OpenDocumentState = {
        uri,
        path: canonPath,
        version: 1,
        content: diskContent,
        stat: currentStamp,
      };
      this.openDocs.set(uri, state);
      this.revision += 1;
      this.sendNotification("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: "gleam",
          version: state.version,
          text: diskContent,
        },
      });
      this.warmedUp = true;
      return {
        uri: state.uri,
        path: state.path,
        version: state.version,
        content: state.content,
        workspaceRevision: this.revision,
      };
    }

    existing.stat = currentStamp;
    if (existing.content !== diskContent) {
      existing.version += 1;
      existing.content = diskContent;
      this.revision += 1;
      // Invalidate previously published diagnostics for the old document version.
      this.publishedDiagnostics.delete(uri);
      this.sendNotification("textDocument/didChange", {
        textDocument: {
          uri,
          version: existing.version,
        },
        contentChanges: [{ text: diskContent }],
      });
    }

    return {
      uri: existing.uri,
      path: existing.path,
      version: existing.version,
      content: existing.content,
      workspaceRevision: this.revision,
    };
  }

  /**
   * Synchronize all project .gleam files from disk with gleam lsp.
   * Restarts gleam lsp cleanly if any known workspace file was deleted (even if
   * never previously opened) or gleam.toml / manifest.toml changed, while ignoring
   * read-only build/packages files opened via gleam_symbols.
   */
  async syncWorkspace(): Promise<string[]> {
    await this.ensureStarted();
    const files = listProjectGleamFiles(this.root);
    const activeUris = new Set(files.map((f) => canonicalPathToUri(f)));

    let needsRestart = false;
    for (const uri of this.knownWorkspaceUris) {
      if (!activeUris.has(uri)) {
        needsRestart = true;
        break;
      }
    }

    const currentConfig = this.readConfigFingerprint();
    if (!needsRestart && this.configFingerprint !== undefined && currentConfig !== this.configFingerprint) {
      needsRestart = true;
    }

    if (needsRestart) {
      await this.restart();
    }

    // Refresh files list after potential coalesced restart and record all known workspace URIs.
    const latestFiles = needsRestart ? listProjectGleamFiles(this.root) : files;
    for (const file of latestFiles) {
      this.knownWorkspaceUris.add(canonicalPathToUri(file));
      this.syncFileInternal(file);
    }

    return latestFiles;
  }

  async restart(): Promise<void> {
    if (this.restartPromise !== null) {
      return this.restartPromise;
    }
    const promise = (async () => {
      await this.close();
      await this.ensureStarted();
    })();
    this.restartPromise = promise;
    try {
      await promise;
    } finally {
      if (this.restartPromise === promise) {
        this.restartPromise = null;
      }
    }
  }

  async ensureWarmedUp(preferredFile?: string): Promise<void> {
    await this.ensureStarted();
    if (this.closing || !this.isReady() || this.warmedUp) {
      return;
    }
    if (preferredFile && fs.existsSync(preferredFile)) {
      this.syncFileInternal(canonicalizePath(preferredFile));
      return;
    }
    const files = listProjectGleamFiles(this.root);
    const first = files[0];
    if (first) {
      this.syncFileInternal(first);
    }
  }

  async documentSymbols(
    absolutePath: string,
    options?: { skipWorkspaceSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<{ snapshot: DocumentSnapshot; symbols: LspDocumentSymbol[] }> {
    if (!options?.skipWorkspaceSync) {
      await this.syncWorkspace();
    }
    const snapshot = await this.syncFile(absolutePath, {
      alreadyCanonical: options?.alreadyCanonical ?? false,
    });
    const res = await this.sendRequest("textDocument/documentSymbol", {
      textDocument: { uri: snapshot.uri },
    });
    return {
      snapshot,
      symbols: Array.isArray(res) ? (res as LspDocumentSymbol[]) : [],
    };
  }

  async workspaceSymbols(query: string): Promise<LspSymbolInformation[] | null> {
    await this.syncWorkspace();
    if (!this.hasCapability("workspaceSymbolProvider")) {
      return null;
    }
    const res = await this.sendRequest("workspace/symbol", { query });
    return Array.isArray(res) ? (res as LspSymbolInformation[]) : [];
  }

  async definition(
    absolutePath: string,
    position: LspPosition,
    options?: { skipSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<Array<LspLocation | LspLocationLink>> {
    if (!options?.skipSync) {
      await this.syncWorkspace();
    }
    const uri = options?.alreadyCanonical ? canonicalPathToUri(absolutePath) : pathToUri(absolutePath);
    const res = await this.sendRequest("textDocument/definition", {
      textDocument: { uri },
      position,
    });
    return normalizeLocationResponse(res);
  }

  async typeDefinition(
    absolutePath: string,
    position: LspPosition,
    options?: { skipSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<Array<LspLocation | LspLocationLink> | null> {
    if (!options?.skipSync) {
      await this.syncWorkspace();
    }
    if (!this.hasCapability("typeDefinitionProvider")) {
      return null;
    }
    const uri = options?.alreadyCanonical ? canonicalPathToUri(absolutePath) : pathToUri(absolutePath);
    const res = await this.sendRequest("textDocument/typeDefinition", {
      textDocument: { uri },
      position,
    });
    return normalizeLocationResponse(res);
  }

  async hover(
    absolutePath: string,
    position: LspPosition,
    options?: { skipSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<LspHover | null> {
    if (!options?.skipSync) {
      await this.syncWorkspace();
    }
    const uri = options?.alreadyCanonical ? canonicalPathToUri(absolutePath) : pathToUri(absolutePath);
    const res = await this.sendRequest("textDocument/hover", {
      textDocument: { uri },
      position,
    });
    if (!res || typeof res !== "object") {
      return null;
    }
    return res as LspHover;
  }

  async references(
    absolutePath: string,
    position: LspPosition,
    includeDeclaration = true,
    options?: { skipSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<LspLocation[]> {
    if (!options?.skipSync) {
      await this.syncWorkspace();
    }
    const uri = options?.alreadyCanonical ? canonicalPathToUri(absolutePath) : pathToUri(absolutePath);
    const res = await this.sendRequest("textDocument/references", {
      textDocument: { uri },
      position,
      context: { includeDeclaration },
    });
    return Array.isArray(res) ? (res as LspLocation[]) : [];
  }

  async prepareRename(
    absolutePath: string,
    position: LspPosition,
    options?: { skipSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<LspPrepareRenameResult | null> {
    if (!options?.skipSync) {
      await this.syncWorkspace();
    }
    const renameCap = this.serverCapabilities.renameProvider;
    const supportsPrepare =
      typeof renameCap === "object" && renameCap !== null && Boolean(renameCap.prepareProvider);
    if (!supportsPrepare) {
      return null;
    }
    const uri = options?.alreadyCanonical ? canonicalPathToUri(absolutePath) : pathToUri(absolutePath);
    const res = await this.sendRequest("textDocument/prepareRename", {
      textDocument: { uri },
      position,
    });
    if (!res || typeof res !== "object") {
      return null;
    }
    return res as LspPrepareRenameResult;
  }

  async rename(
    absolutePath: string,
    position: LspPosition,
    newName: string,
    options?: { skipSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<LspWorkspaceEdit | null> {
    if (!options?.skipSync) {
      await this.syncWorkspace();
    }
    const uri = options?.alreadyCanonical ? canonicalPathToUri(absolutePath) : pathToUri(absolutePath);
    const res = await this.sendRequest("textDocument/rename", {
      textDocument: { uri },
      position,
      newName,
    });
    if (!res || typeof res !== "object") {
      return null;
    }
    return res as LspWorkspaceEdit;
  }

  async codeActions(
    absolutePath: string,
    range: LspRange,
    diagnostics: LspDiagnostic[] = [],
    options?: { skipSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<LspCodeAction[]> {
    if (!options?.skipSync) {
      await this.syncWorkspace();
    }
    if (!this.hasCapability("codeActionProvider")) {
      return [];
    }
    const uri = options?.alreadyCanonical ? canonicalPathToUri(absolutePath) : pathToUri(absolutePath);
    const res = await this.sendRequest("textDocument/codeAction", {
      textDocument: { uri },
      range,
      context: { diagnostics },
    });
    return Array.isArray(res) ? (res as LspCodeAction[]) : [];
  }

  async formatting(
    absolutePath: string,
  ): Promise<{ supported: boolean; snapshot: DocumentSnapshot; edits: LspTextEdit[] }> {
    const snapshot = await this.syncFile(absolutePath);
    if (!this.hasCapability("documentFormattingProvider")) {
      return { supported: false, snapshot, edits: [] };
    }
    const res = await this.sendRequest("textDocument/formatting", {
      textDocument: { uri: snapshot.uri },
      options: { tabSize: 2, insertSpaces: true },
    });
    return {
      supported: true,
      snapshot,
      edits: Array.isArray(res) ? (res as LspTextEdit[]) : [],
    };
  }

  async pullDiagnostics(absolutePath: string): Promise<LspDiagnostic[] | null> {
    await this.ensureStarted();
    if (!this.hasCapability("diagnosticProvider")) {
      return null;
    }
    const snapshot = await this.syncFile(absolutePath);
    const res = await this.sendRequest("textDocument/diagnostic", {
      textDocument: { uri: snapshot.uri },
    });
    if (
      res &&
      typeof res === "object" &&
      "items" in res &&
      Array.isArray((res as { items: unknown }).items)
    ) {
      return (res as { items: LspDiagnostic[] }).items;
    }
    return [];
  }

  async close(): Promise<void> {
    this.closing = true;
    const activeGen = this.generation;
    const child = this.process;
    if (!child) {
      this.initialized = false;
      this.openDocs.clear();
      this.publishedDiagnostics.clear();
      this.serverCapabilities = {};
      this.warmedUp = false;
      return;
    }

    let sentExit = false;
    try {
      if (this.initialized && child.exitCode === null && !child.killed) {
        await this.sendRequestInternal("shutdown", null, 1500, activeGen).catch(() => undefined);
        this.sendNotification("exit", null);
        sentExit = true;
      }
    } catch {
      // Fall through to graceful termination.
    }

    // Invalidate current generation so stale exit callbacks do not race future restarts.
    this.generation += 1;
    this.process = null;
    this.initialized = false;
    this.openDocs.clear();
    this.publishedDiagnostics.clear();
    this.serverCapabilities = {};
    this.warmedUp = false;
    this.rejectAllPending(new Error("gleam lsp closed"));

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(graceTimer);
        clearTimeout(killTimer);
        resolve();
      };

      child.once("exit", done);

      const terminateNow = () => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            done();
          }
        }
      };

      // Give the process 200ms to exit cleanly after `exit` notification before SIGTERM.
      const graceTimer = setTimeout(terminateNow, sentExit ? 200 : 0);

      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }
        done();
      }, 1200);
    });
  }
}

function normalizeLocationResponse(res: unknown): Array<LspLocation | LspLocationLink> {
  if (!res) return [];
  if (Array.isArray(res)) {
    return res as Array<LspLocation | LspLocationLink>;
  }
  if (typeof res === "object") {
    return [res as LspLocation | LspLocationLink];
  }
  return [];
}

export class LspManager {
  private readonly gleamBin: string;
  private readonly requestTimeoutMs: number;
  private readonly clients = new Map<string, GleamLspClient>();

  constructor(gleamBin: string, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.gleamBin = gleamBin;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  getClient(projectRoot: string): GleamLspClient {
    const canonRoot = canonicalizePath(projectRoot);
    let client = this.clients.get(canonRoot);
    if (!client) {
      client = new GleamLspClient({
        gleamBin: this.gleamBin,
        root: canonRoot,
        requestTimeoutMs: this.requestTimeoutMs,
      });
      this.clients.set(canonRoot, client);
    }
    return client;
  }

  async closeAll(): Promise<void> {
    const all = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.all(all.map((c) => c.close()));
  }
}
