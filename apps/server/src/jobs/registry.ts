// Job handlers by kind (design section 8). Handlers register once at module load; the
// runner looks them up when it claims a job.
import type { BatchProvider, batchProviderFor } from '@opportun/ai';
import type { DemoResetGate } from '../lib/demoResetGate';
import type { FastifyBaseLogger } from 'fastify';
import type { z } from 'zod';
import type { DocumentStore } from '../adapters/documentStore';
import type { MailProvider } from '../adapters/mailProvider';
import type { Db } from '../db/client';
import type { safeFetch } from '../lib/safeFetch';
import type { Storage } from '../lib/storage';
import { provideHandlerLookup } from '../lib/jobHandlerLookup';
import { provideJobKinds } from '../obs/catalog';

/** App services a handler may need; the runner passes what the app was built with. */
export interface JobServices {
  storage: Storage;
  documentStore: DocumentStore;
  /** The Reactive Resume store, alongside documentStore (#19): a handler that registers an
   * existing document resolves which one to use per user (readDocumentStorePref), the same
   * way POST /resumes does, rather than always registering through Google. */
  reactiveResumeStore: DocumentStore;
  /** Resumes stored on this server (store local_file, #284). The snapshot job (#115) asks every
   * store for its export, this one included, rather than deciding itself which can give one. */
  localFileStore: DocumentStore;
  /** Gmail (or a fake in tests); read-only. */
  mailProvider: MailProvider;
  /** The SSRF-safe fetch discovery adapters use (tests substitute a recording fake). */
  sourceFetch: typeof safeFetch;
  log: FastifyBaseLogger;
  /** The demo reset job's credentials source (issue #280); real process.env in production,
   *  a literal object in tests (#292). */
  env: NodeJS.ProcessEnv;
  /** The nightly reset's gate (#618, lib/demoResetGate.ts): on a demo server only. A shared demo
   *  account's job holds it around its run; the reset holds it exclusively. */
  demoResetGate?: DemoResetGate;
  /** Assisted apply is on (config submissionsEnabled: on unless OPPORTUN_SUBMISSIONS=0, never on
   *  the demo, #455); mail ingest matches confirmations only then (#119). */
  submissions: boolean;
  /** OPPORTUN_DEMO=1: this is the demo server, whose administrator is a shared login. */
  demo: boolean;
  /** Finds a provider's ranking batch client (#441): batchProviderFor (Anthropic's, #509, and
   *  OpenAI's, #510), or a fake in tests. Absent means batchProviderFor. */
  rankBatchProvider: (target: Parameters<typeof batchProviderFor>[0]) => BatchProvider | null;
}

/** Per-run context, passed as the third argument to run(). */
export interface JobContext {
  jobId: string;
  /** The user the job acts for; null for instance jobs (backups). */
  userId: string | null;
  /** 1 on the first run, 2 on the first retry, and so on. */
  attempt: number;
  /** This job row's attempt budget (handler.maxAttempts at enqueue time): attempt >= maxAttempts
   * means the runner marks it dead if this run also fails, which a handler can act on. */
  maxAttempts: number;
  services: Partial<JobServices>;
  /** Stores progress or an outcome on the job row (jobs.result). */
  setResult(value: unknown): Promise<void>;
  /** The runner is shutting down. A job that loops over a long list stops between items. */
  stopping(): boolean;
}

export interface JobHandler<P> {
  kind: string;
  payloadSchema: z.ZodType<P>;
  maxAttempts: number;
  run(db: Db, payload: P, ctx: JobContext): Promise<void>;
  /**
   * The job has just been marked dead, whatever killed it (its retries ran out, or it was orphaned
   * or spent when the runner started: jobs/runner.ts): settles what its run would have, so nothing
   * waits for an outcome that will not come (#869). A throw is logged and changes nothing about
   * the job. Not called for a payload that no longer validates, nor for a job cancelled on demand.
   */
  onDead?(db: Db, payload: P, ctx: { userId: string | null }): Promise<void>;
  /**
   * Called once the job's row is `done` and only then (#871): for what came while it ended, and was
   * deduped onto it. A throw is logged and changes nothing about the job. On a demo server it runs inside
   * the hold its job had, or not at all.
   */
  onDone?(db: Db, payload: P, ctx: { userId: string | null }): Promise<void>;
  /**
   * Payload fields that carry content the app does not keep, removed from the stored row when
   * the job finishes (done or dead). `comms.classify` carries the message body this way: the
   * body is not persisted anywhere else, so the job row must not become the copy that outlives
   * it. The rest of the payload stays, because the job row is the record that it ran.
   */
  transientPayloadKeys?: readonly string[];
  /**
   * The demo reset itself (#618): it takes the reset gate exclusively, so it must not hold its
   * shared side as every other instance job does on a demo server (jobs/runner.ts).
   */
  takesDemoResetGateItself?: true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- handlers carry their own payload types
const handlers = new Map<string, JobHandler<any>>();

/** Registers (or replaces) the handler for handler.kind. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see handlers
export function registerJob(handler: JobHandler<any>): void {
  handlers.set(handler.kind, handler);
}

export function unregisterJob(kind: string): void {
  handlers.delete(kind);
}

/** Every registered job kind, for the route- and job-shape tests (#114). */
export function registeredJobKinds(): string[] {
  return [...handlers.keys()].sort();
}

// The catalog's opportun.job.kind values are these, read at each use (#764).
provideJobKinds(registeredJobKinds);

export function getJobHandler(kind: string): JobHandler<unknown> | undefined {
  return handlers.get(kind);
}

// enqueue (lib/jobQueue.ts) parses a kind's payload and takes its attempts from here (#788).
provideHandlerLookup(getJobHandler);

/** A service the handler cannot run without; throws (so the job retries) when missing. */
export function requireService<K extends keyof JobServices>(
  ctx: JobContext,
  name: K,
): JobServices[K] {
  // eslint-disable-next-line security/detect-object-injection -- name is a typed key
  const service = ctx.services[name];
  if (service === undefined) throw new Error(`job service unavailable: ${name}`);
  return service as JobServices[K];
}
