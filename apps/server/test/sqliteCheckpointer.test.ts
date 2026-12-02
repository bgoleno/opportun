// The optional background WAL checkpointer (https://github.com/bgoleno/opportun/issues/383):
// SQLite only, off by default. With it on, a worker thread checkpoints on its own connection
// once enough of the WAL waits to be copied, or once anything has waited long enough, and the
// main connection's own automatic checkpoint moves to a backstop. When the worker stops, for any
// reason, the main connection goes back to its default.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { endianness, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDbConfig } from '../src/config';
import { rawRun, type SqliteHandle } from '../src/db/client';
import { startBackgroundCheckpointer, type CheckpointRecord } from '../src/db/checkpointer';
import {
  attemptDue,
  heldBackByReader,
  readWalIndex,
  unreadableTooLong,
} from '../src/db/checkpointWorker';
import { readOperatorBytesAt } from '../src/lib/storage';
import { sqliteOnly } from './db';
import { openTestDb } from './helpers';
import { PATIENCE_MS } from './patience';

const until = async (check: () => boolean): Promise<void> => {
  const end = Date.now() + PATIENCE_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const autocheckpoint = (h: SqliteHandle) =>
  h.sqlite.pragma('wal_autocheckpoint', { simple: true }) as number;

/** Writes `rows` rows of about a page each. */
async function write(h: SqliteHandle, rows: number): Promise<void> {
  await rawRun(h.db, sql`CREATE TABLE IF NOT EXISTS bench_383 (v TEXT)`);
  for (let i = 0; i < rows; i++) {
    await rawRun(h.db, sql`INSERT INTO bench_383 (v) VALUES (${'x'.repeat(3_500)})`);
  }
}

/**
 * Another connection, on a thread of its own, that holds the checkpoint lock as SQLite holds it for any
 * checkpoint: wal_checkpoint(RESTART) keeps it while it waits for a reader with an older snapshot (until
 * that reader ends, or its busy timeout). FULL is the same for a reader whose snapshot is not the last.
 * One that finds the lock taken, by the worker's own checkpoint say, is refused at once, whatever its
 * busy timeout (busy 1, log -1), so it is tried until it is not
 * (https://github.com/bgoleno/opportun/issues/1033).
 */
function holdCheckpointLock(file: string, mode: 'RESTART' | 'FULL' = 'RESTART') {
  const worker = new Worker(
    `const { workerData, parentPort } = require('node:worker_threads');
     const Database = require(workerData.driver);
     const db = new Database(workerData.file);
     db.pragma('busy_timeout = ' + workerData.busyMs);
     const pause = new Int32Array(new SharedArrayBuffer(4));
     for (;;) {
       const [r] = db.pragma('wal_checkpoint(' + workerData.mode + ')');
       if (r.busy === 0 || r.log !== -1) break;
       parentPort.postMessage('refused');
       Atomics.wait(pause, 0, 0, 5);
     }
     db.close();`,
    {
      eval: true,
      workerData: {
        driver: createRequire(import.meta.url).resolve('better-sqlite3'),
        file,
        mode,
        busyMs: PATIENCE_MS,
      },
    },
  );
  let failed: unknown;
  worker.on('error', (err) => (failed = err));
  let refusals = 0;
  worker.on('message', () => (refusals += 1));
  const ended = new Promise<void>((r) => worker.once('exit', () => r()));
  /** Until it has the lock; the lock is asked without a checkpoint, which could take it (#1033). */
  const held = async (): Promise<void> => {
    const probe = new Database(file, { timeout: 0 });
    try {
      await until(() => {
        if (failed !== undefined) throw failed;
        return writersKeptOut(probe);
      });
    } finally {
      probe.close();
    }
  };
  return {
    held,
    ended,
    refusals: () => refusals,
    stop: async () => void (await worker.terminate()),
  };
}

/**
 * Whether somebody keeps writers out now. A RESTART or a FULL does from before it copies anything, once it has the
 * checkpoint lock, until it is done. Where nothing else writes, that is what tells it is there.
 */
function writersKeptOut(probe: Database.Database): boolean {
  try {
    probe.exec('BEGIN IMMEDIATE');
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_BUSY') return true;
    throw err;
  }
  probe.exec('ROLLBACK');
  return false;
}

const shmOf = (dataDir: string) => join(dataDir, 'opportun.db-shm');

/**
 * Leaves the wal-index header's two copies unequal, as SQLite does for a moment in every commit
 * (it writes the second copy, then the first), by changing one byte of the second copy's change
 * counter. Returns what puts that byte back. Only while the test's own connection is idle: a
 * statement on it would find the copies unequal and rebuild the header itself.
 */
function tearHeader(shm: string): () => void {
  const at = 48 + 8;
  const original = Buffer.alloc(1);
  const fd = openSync(shm, 'r+');
  try {
    readSync(fd, original, 0, 1, at);
    writeSync(fd, Buffer.from([original[0]! ^ 0xff]), 0, 1, at);
  } finally {
    closeSync(fd);
  }
  return () => {
    const again = openSync(shm, 'r+');
    try {
      writeSync(again, original, 0, 1, at);
    } finally {
      closeSync(again);
    }
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the background checkpointer flag (#383)', () => {
  it('is off unless OPPORTUN_SQLITE_BACKGROUND_CHECKPOINT=1', () => {
    expect(loadDbConfig({})).toEqual({ dialect: 'sqlite' });
    expect(loadDbConfig({ OPPORTUN_SQLITE_BACKGROUND_CHECKPOINT: '0' })).toEqual({
      dialect: 'sqlite',
    });
    // Empty, as compose passes a variable the operator left unset (`${...:-}`): off.
    expect(loadDbConfig({ OPPORTUN_SQLITE_BACKGROUND_CHECKPOINT: '' })).toEqual({
      dialect: 'sqlite',
    });
    expect(loadDbConfig({ OPPORTUN_SQLITE_BACKGROUND_CHECKPOINT: '1' })).toEqual({
      dialect: 'sqlite',
      backgroundCheckpoint: true,
    });
  });
});

describe('which checkpoint a reader held back (#383, tl on #393)', () => {
  // Arguments: the frames in the WAL when the worker read its header just before the checkpoint,
  // then the checkpoint's own log and checkpointed counts.
  it('not one that copied every frame there was when it started: the rest came in while it ran', () => {
    // Logged in "keeps up under steady writes": three frames were committed during the checkpoint.
    expect(heldBackByReader(123, 129, 126)).toBe(false);
    expect(heldBackByReader(123, 123, 123)).toBe(false);
  });

  it('one that stopped short of frames that were there when it started: a reader holds them', () => {
    expect(heldBackByReader(123, 123, 100)).toBe(true);
    expect(heldBackByReader(123, 129, 120)).toBe(true);
  });

  it('not one on a WAL that started again after the read, when it copied all of the new one', () => {
    expect(heldBackByReader(123, 10, 10)).toBe(false);
    expect(heldBackByReader(123, 10, 8)).toBe(true);
  });
});

// The worker's one decision on each look (https://github.com/bgoleno/opportun/issues/831): whether to
// checkpoint now. Only an attempt that was held back (a reader's snapshot, or another connection
// holding the checkpoint lock) waits the retry delay; this is what "keeps up under steady writes"
// once proved by timing, which a loaded host can stretch.
describe('when the worker checkpoints (#831)', () => {
  const RETRY = 1_000;

  it('at once when the WAL calls for it and the last attempt copied everything', () => {
    expect(attemptDue('size', false, 10_005, 10_000, RETRY)).toBe(true);
    expect(attemptDue('age', false, 10_005, 10_000, RETRY)).toBe(true);
  });

  it('not before the retry delay after an attempt that was held back', () => {
    expect(attemptDue('size', true, 10_999, 10_000, RETRY)).toBe(false);
    expect(attemptDue('age', true, 10_500, 10_000, RETRY)).toBe(false);
  });

  it('again once the retry delay has passed', () => {
    expect(attemptDue('size', true, 11_000, 10_000, RETRY)).toBe(true);
  });

  it('not at all when nothing calls for it, whatever came before', () => {
    expect(attemptDue(undefined, false, 99_999, 0, RETRY)).toBe(false);
    expect(attemptDue(undefined, true, 99_999, 0, RETRY)).toBe(false);
  });
});

describe('when a header that cannot be read ends the worker (#383, tl on #393)', () => {
  // Arguments: when the worker's looks started finding the header unreadable, the time of this
  // look, and the limit. SQLite writes the header's two copies one after the other with no lock a
  // plain read respects, so a writer descheduled in between leaves them unequal for a while.
  it('not the first unreadable look', () => {
    expect(unreadableTooLong(10_000, 10_000, 5_000)).toBe(false);
  });

  it('not while it has been unreadable for up to the limit', () => {
    expect(unreadableTooLong(10_000, 14_999, 5_000)).toBe(false);
    expect(unreadableTooLong(10_000, 15_000, 5_000)).toBe(false);
  });

  it('once it has stayed unreadable past the limit, as a layout the worker does not know does', () => {
    expect(unreadableTooLong(10_000, 15_001, 5_000)).toBe(true);
    expect(unreadableTooLong(10_000, 60_000, 5_000)).toBe(true);
  });
});

describe('readOperatorBytesAt, the read the worker makes (#383, NFR-SEC11)', () => {
  it('reads a slice of a regular file, and nothing through a symlink or a relative path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opportun-383-'));
    try {
      const file = join(dir, 'f');
      writeFileSync(file, 'abcdefgh');
      expect(readOperatorBytesAt(file, 2, 3)?.toString()).toBe('cde');
      // Past the end: fewer bytes, as a short read.
      expect(readOperatorBytesAt(file, 6, 10)?.toString()).toBe('gh');
      const link = join(dir, 'link');
      symlinkSync(file, link);
      expect(readOperatorBytesAt(link, 0, 3)).toBeUndefined();
      expect(readOperatorBytesAt('f', 0, 3)).toBeUndefined();
      expect(readOperatorBytesAt(join(dir, 'missing'), 0, 3)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads nothing from a FIFO, or through a relative path to a file that exists (sec)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opportun-383-'));
    try {
      // A FIFO is not a regular file: it is refused before any open, which on a FIFO with no
      // writer would wait forever.
      const fifo = join(dir, 'fifo');
      expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
      expect(readOperatorBytesAt(fifo, 0, 3)).toBeUndefined();
      // A relative path is refused even when it names a real file from the working directory.
      const file = join(dir, 'f');
      writeFileSync(file, 'abcdefgh');
      const fromCwd = relative(process.cwd(), file);
      expect(isAbsolute(fromCwd)).toBe(false);
      expect(existsSync(fromCwd)).toBe(true);
      expect(readOperatorBytesAt(fromCwd, 0, 3)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(sqliteOnly)('the wal-index header the worker reads (#383)', () => {
  // The worker's one dependency on SQLite's internals: if a better-sqlite3 upgrade changes the
  // layout, this fails before the worker misreads it.
  it("matches SQLite's own figures before and after a checkpoint, and after a WAL restart", () => {
    const dir = mkdtempSync(join(tmpdir(), 'opportun-383-'));
    const file = join(dir, 't.db');
    const db = new Database(file);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('wal_autocheckpoint = 0');
      const pageSize = Number(db.pragma('page_size', { simple: true }));
      db.exec('CREATE TABLE t (v TEXT)');
      const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
      for (let i = 0; i < 50; i++) insert.run('x'.repeat(3_500));
      const before = readWalIndex(`${file}-shm`, pageSize)!;
      expect(before.nBackfill).toBe(0);
      const [first] = db.pragma('wal_checkpoint(PASSIVE)') as {
        log: number;
        checkpointed: number;
      }[];
      expect(before.mxFrame).toBe(first!.log);
      expect(readWalIndex(`${file}-shm`, pageSize)).toEqual({
        mxFrame: first!.log,
        nBackfill: first!.checkpointed,
      });
      // All of it copied, the next write restarts the WAL from its first frame.
      insert.run('y');
      const restarted = readWalIndex(`${file}-shm`, pageSize)!;
      expect(restarted.mxFrame).toBeLessThan(before.mxFrame);
      const [second] = db.pragma('wal_checkpoint(PASSIVE)') as { log: number }[];
      expect(restarted.mxFrame).toBe(second!.log);
      // A page size other than the database's is a header it does not recognise.
      expect(readWalIndex(`${file}-shm`, pageSize * 2)).toBeUndefined();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A -shm file whose two header copies hold these fields, and nBackfill after them. */
  function shm(fields: {
    version: number;
    isInit: number;
    szPage: number;
    mxFrame: number;
    nBackfill: number;
  }) {
    const b = Buffer.alloc(100);
    const little = endianness() === 'LE';
    const header = Buffer.alloc(48);
    if (little) header.writeUInt32LE(fields.version, 0);
    else header.writeUInt32BE(fields.version, 0);
    header.writeUInt8(fields.isInit, 12);
    if (little) header.writeUInt16LE(fields.szPage, 14);
    else header.writeUInt16BE(fields.szPage, 14);
    if (little) header.writeUInt32LE(fields.mxFrame, 16);
    else header.writeUInt32BE(fields.mxFrame, 16);
    header.copy(b, 0);
    header.copy(b, 48);
    if (little) b.writeUInt32LE(fields.nBackfill, 96);
    else b.writeUInt32BE(fields.nBackfill, 96);
    return b;
  }

  it('reads a header it recognises, an empty WAL as nothing waiting, and refuses the rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opportun-383-'));
    try {
      const at = join(dir, 'x.db-shm');
      const read = (fields: Parameters<typeof shm>[0]) => {
        writeFileSync(at, shm(fields));
        return readWalIndex(at, 4_096);
      };
      const ok = { version: 3007000, isInit: 1, szPage: 4_096, mxFrame: 5, nBackfill: 2 };
      expect(read(ok)).toEqual({ mxFrame: 5, nBackfill: 2 });
      // A database closed cleanly and opened again: an initialised header for an empty WAL,
      // whose page size is not set until the first frame (tl on #393).
      expect(read({ ...ok, szPage: 0, mxFrame: 0, nBackfill: 0 })).toEqual({
        mxFrame: 0,
        nBackfill: 0,
      });
      expect(read({ ...ok, version: 3007001 })).toBeUndefined();
      expect(read({ ...ok, isInit: 0 })).toBeUndefined();
      expect(read({ ...ok, szPage: 8_192 })).toBeUndefined();
      expect(read({ ...ok, szPage: 0 })).toBeUndefined();
      expect(read({ ...ok, mxFrame: 1, nBackfill: 2 })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(sqliteOnly)('the background checkpointer (#383)', () => {
  it('off by default: the main connection checkpoints at 100 pages, and no worker runs', async () => {
    const opened = await openTestDb();
    try {
      const h = opened.handle as SqliteHandle;
      expect(autocheckpoint(h)).toBe(100);
      expect(h.checkpointer).toBeUndefined();
    } finally {
      await opened.close();
    }
  });

  it('on: the main connection keeps a backstop, and the worker checkpoints once enough waits', async () => {
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { maxPages: 200, pollMs: 20 },
    });
    try {
      const h = opened.handle as SqliteHandle;
      expect(autocheckpoint(h)).toBe(10_000);
      const file = join(opened.dataDir, 'opportun.db');
      const before = statSync(file).size;
      await write(h, 300);
      // Only a checkpoint copies the WAL's pages into the database file, and the backstop is
      // far above what was written: the worker ran it.
      await until(() => h.checkpointer!.checkpoints > 0);
      await until(() => statSync(file).size > before + 500_000);
    } finally {
      await opened.close();
    }
  });

  it('keeps up under steady writes', async () => {
    // A liveness check (#831): every burst over the threshold gets its checkpoint. That only a
    // held-back attempt waits the retry delay is proved without timing by attemptDue's tests above.
    // The real retry delay (1 s) and a generous bound per burst: a checkpoint lock another
    // connection holds for a moment under load delays a burst by about a second, not past this.
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { maxPages: 50, pollMs: 20 },
    });
    try {
      const h = opened.handle as SqliteHandle;
      // The worker thread first: its start is not what is measured (#732).
      await h.checkpointer!.ready;
      // Six bursts of 60 pages, each over the threshold.
      for (let burst = 0; burst < 6; burst++) {
        const before = h.checkpointer!.checkpoints;
        await write(h, 60);
        await until(() => h.checkpointer!.checkpoints > before);
      }
      expect(h.checkpointer!.checkpoints).toBeGreaterThanOrEqual(6);
    } finally {
      await opened.close();
    }
  });

  it('a checkpoint lock another connection holds delays the worker only until it is released (#831)', async () => {
    // The age bound, short, so the worker's attempt comes while the lock is held, with no write in
    // that window: a RESTART that waits for a reader also keeps writers out.
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { maxPages: 50, maxWaitMs: 500, pollMs: 20 },
    });
    const file = join(opened.dataDir, 'opportun.db');
    // The lock is held by a RESTART that waits for a reader (holdCheckpointLock). While it does, the
    // worker's own PASSIVE checkpoint gets busy with log -1, which the worker counts as held back.
    const reader = new Database(file, { readonly: true });
    let holder: ReturnType<typeof holdCheckpointLock> | undefined;
    try {
      const h = opened.handle as SqliteHandle;
      await h.checkpointer!.ready;
      await write(h, 1);
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM bench_383').get();
      // Frames after the reader's snapshot, below the size threshold: only the age bound calls
      // for their checkpoint, half a second on, while the lock is held.
      await write(h, 10);
      holder = holdCheckpointLock(file);
      await holder.held();
      const during = h.checkpointer!.checkpoints;
      // Past the age bound with the lock held: the worker's attempt did nothing, so none is counted.
      await new Promise((r) => setTimeout(r, 1_500));
      expect(h.checkpointer!.checkpoints).toBe(during);
      // Release: the reader ends, and the holder's RESTART copies what is left and finishes.
      reader.exec('COMMIT');
      await holder.ended;
      // A burst after the release: the worker checkpoints it once its retry delay has passed.
      const after = h.checkpointer!.checkpoints;
      await write(h, 60);
      await until(() => h.checkpointer!.checkpoints > after);
    } finally {
      if (reader.inTransaction) reader.exec('COMMIT');
      reader.close();
      await holder?.stop();
      await opened.close();
    }
  });

  // What the test above stands on (https://github.com/bgoleno/opportun/issues/1033): its holder met the
  // lock taken, by the worker's checkpoint or by the test's own look at it, and ended without holding.
  it('a holder whose first RESTART is refused at once still comes to hold the checkpoint lock', async () => {
    const opened = await openTestDb();
    const file = join(opened.dataDir, 'opportun.db');
    const older = new Database(file, { readonly: true });
    const latest = new Database(file, { readonly: true });
    const read = (db: Database.Database) => {
      db.exec('BEGIN');
      db.prepare('SELECT count(*) FROM bench_383').get();
    };
    const holders: ReturnType<typeof holdCheckpointLock>[] = [];
    const hold = (mode?: 'FULL') => {
      const h = holdCheckpointLock(file, mode);
      holders.push(h);
      return h;
    };
    const probe = new Database(file, { timeout: 0 });
    try {
      const h = opened.handle as SqliteHandle;
      await write(h, 1);
      read(older);
      await write(h, 10);
      // Waits for the older snapshot only, so it lets go when the test says, and not by a clock.
      const first = hold('FULL');
      await first.held();
      read(latest);
      const second = hold();
      await until(() => second.refusals() > 0);
      older.exec('COMMIT');
      await first.ended;
      await second.held();
      // And keeps it, as long as the reader it waits for is there.
      await new Promise((r) => setTimeout(r, 300));
      expect(writersKeptOut(probe)).toBe(true);
      latest.exec('COMMIT');
      await second.ended;
      expect(writersKeptOut(probe)).toBe(false);
    } finally {
      for (const db of [older, latest]) {
        if (db.inTransaction) db.exec('COMMIT');
        db.close();
      }
      probe.close();
      for (const held of holders) await held.stop();
      await opened.close();
    }
  });

  it('starts on an existing database closed cleanly, whose WAL is empty until the first write', async () => {
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { pollMs: 20 },
    });
    try {
      // The fresh database's migrations wrote frames; a clean close empties the WAL.
      const h = (await opened.reopen()) as SqliteHandle;
      await h.checkpointer!.ready;
      const outcome = await Promise.race([
        h.checkpointer!.stopped.then(() => 'stopped'),
        new Promise((r) => setTimeout(() => r('running'), 300)),
      ]);
      expect(outcome).toBe('running');
      expect(autocheckpoint(h)).toBe(10_000);
    } finally {
      await opened.close();
    }
  });

  it('the age bound runs from the oldest frame not yet copied: steady writes do not checkpoint on every poll', async () => {
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      // The size threshold out of reach, so every checkpoint here is the age bound's.
      checkpointerTuning: { maxPages: 1_000_000, maxWaitMs: 300, pollMs: 20 },
    });
    try {
      const h = opened.handle as SqliteHandle;
      await h.checkpointer!.ready;
      await rawRun(h.db, sql`CREATE TABLE IF NOT EXISTS bench_383 (v TEXT)`);
      const started = Date.now();
      // Small writes back to back, one per turn of the loop: a frame is waiting at every look the
      // worker takes, the one straight after a checkpoint included. They go on until 3 s have
      // passed and 3 checkpoints have come, whichever is later (at most PATIENCE_MS): a busy machine
      // can delay a checkpoint by more than its age bound, so a fixed window can miss one
      // (tl on #393), and the bound below is measured against the time the writes took.
      let writing = true;
      const writer = (async () => {
        while (writing) {
          await rawRun(h.db, sql`INSERT INTO bench_383 (v) VALUES ('x')`);
          await new Promise((r) => setImmediate(r));
        }
      })();
      try {
        await until(() => Date.now() - started >= 3_000 && h.checkpointer!.checkpoints >= 3);
      } finally {
        writing = false;
        await writer;
      }
      const elapsed = Date.now() - started;
      // At most one checkpoint per age bound, plus two, not one per poll: with a bound that never
      // re-arms, 232 to 533 were measured in about 3 s.
      expect(h.checkpointer!.checkpoints).toBeLessThanOrEqual(Math.ceil(elapsed / 300) + 2);
    } finally {
      await opened.close();
    }
  });

  it('a checkpoint a reader holds back is retried after a delay, not on every poll', async () => {
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { maxPages: 50, pollMs: 20 },
    });
    const h = opened.handle as SqliteHandle;
    // A reader with a snapshot from before the writes: no checkpoint can copy past it.
    const reader = new Database(join(opened.dataDir, 'opportun.db'), { readonly: true });
    try {
      await h.checkpointer!.ready;
      await write(h, 1);
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM bench_383').get();
      const before = h.checkpointer!.checkpoints;
      await write(h, 100);
      // The first attempt, however long the worker takes to make it (#716: a fixed 800 ms wait
      // here failed on a loaded runner, where the worker had not tried yet).
      await until(() => h.checkpointer!.checkpoints - before >= 1);
      const from = Date.now();
      const first = h.checkpointer!.checkpoints;
      // Once held back, the next attempt waits a second (RETRY_MS): at most one more per second the
      // wait took, the part seconds at its ends included, and not one per poll (about 40 at this
      // 20 ms poll). A busy host makes the wait longer than was asked (#948).
      await new Promise((r) => setTimeout(r, 800));
      const most = Math.floor((Date.now() - from) / 1_000) + 2;
      expect(h.checkpointer!.checkpoints - first).toBeLessThanOrEqual(most);
    } finally {
      if (reader.inTransaction) reader.exec('COMMIT');
      reader.close();
      await opened.close();
    }
  });

  it('under the size threshold and its time bound, nothing is checkpointed', async () => {
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { maxPages: 1_000, maxWaitMs: 60_000, pollMs: 20 },
    });
    try {
      const h = opened.handle as SqliteHandle;
      // Running, not merely not started yet.
      await h.checkpointer!.ready;
      await write(h, 20);
      await new Promise((r) => setTimeout(r, 400));
      expect(h.checkpointer!.checkpoints).toBe(0);
    } finally {
      await opened.close();
    }
  });

  it('a write left waiting past the time bound is checkpointed: a quiet server is still synced', async () => {
    const checkpoints: CheckpointRecord[] = [];
    const opened = await openTestDb();
    const h = opened.handle as SqliteHandle;
    try {
      // What db/client.ts starts, with a short time bound and the checkpoints recorded.
      h.sqlite.pragma('wal_autocheckpoint = 10000');
      const cp = startBackgroundCheckpointer(join(opened.dataDir, 'opportun.db'), {
        pragmas: [],
        pageSize: Number(h.sqlite.pragma('page_size', { simple: true })),
        maxPages: 1_000,
        maxWaitMs: 300,
        pollMs: 20,
        onStopped: () => undefined,
        onCheckpoint: (c) => checkpoints.push(c),
      });
      try {
        await write(h, 5);
        await until(() => checkpoints.length > 0);
        expect(checkpoints[0]).toMatchObject({ reason: 'age' });
        expect(checkpoints[0]!.checkpointed).toBe(checkpoints[0]!.log);
      } finally {
        await cp.stop();
      }
    } finally {
      await opened.close();
    }
  });

  // However fast the host writes (https://github.com/bgoleno/opportun/issues/1098). On a quick host
  // the 300 rows are written within one poll and one checkpoint copies them all. On a slow one the
  // writes outlast polls: the worker checkpoints by size as they go, and what is left after its last
  // checkpoint, fewer frames than maxPages, is copied only once the age bound passes. The second case
  // is that order, made every time: one checkpoint during the writes, then fewer frames than maxPages.
  // A short age bound copies that rest within a poll or two, so neither waits on how fast the host is;
  // with the default (60 s), the slow order outlasted this test's patience (20 s).
  it.each([
    ['in one burst', false],
    ['with a checkpoint during the writes', true],
  ])(
    "after the worker's checkpoint, the next write reuses the WAL from its start (%s)",
    async (_how, checkpointBetween) => {
      const opened = await openTestDb({
        backgroundCheckpoint: true,
        checkpointerTuning: { maxPages: 200, maxWaitMs: 200, pollMs: 20 },
      });
      try {
        const h = opened.handle as SqliteHandle;
        const pageSize = Number(h.sqlite.pragma('page_size', { simple: true }));
        if (checkpointBetween) {
          // About 3 frames a row: 100 rows pass maxPages, and the 10 after the checkpoint do not.
          await write(h, 100);
          await until(() => h.checkpointer!.checkpoints >= 1);
          await write(h, 10);
        } else {
          await write(h, 300);
        }
        await until(() => {
          const index = readWalIndex(shmOf(opened.dataDir), pageSize);
          return index !== undefined && index.nBackfill === index.mxFrame && index.mxFrame > 0;
        });
        const full = readWalIndex(shmOf(opened.dataDir), pageSize)!;
        await write(h, 1);
        expect(readWalIndex(shmOf(opened.dataDir), pageSize)!.mxFrame).toBeLessThan(full.mxFrame);
      } finally {
        await opened.close();
      }
    },
  );

  it("the worker's connection runs with the sync settings it is given", async () => {
    const opened = await openTestDb();
    const h = opened.handle as SqliteHandle;
    try {
      const cp = startBackgroundCheckpointer(join(opened.dataDir, 'opportun.db'), {
        // Not the defaults, so the worker reporting them shows it applied them.
        pragmas: ['synchronous = 2', 'fullfsync = 1', 'checkpoint_fullfsync = 1'],
        pageSize: Number(h.sqlite.pragma('page_size', { simple: true })),
        onStopped: () => undefined,
      });
      try {
        await expect(cp.ready).resolves.toEqual({
          synchronous: 2,
          fullfsync: 1,
          checkpoint_fullfsync: 1,
        });
      } finally {
        await cp.stop();
      }
    } finally {
      await opened.close();
    }
  });

  it("the server passes the worker the main connection's own sync settings", async () => {
    const opened = await openTestDb({ backgroundCheckpoint: true });
    try {
      const h = opened.handle as SqliteHandle;
      const main = (name: string) => h.sqlite.pragma(name, { simple: true });
      await expect(h.checkpointer!.ready).resolves.toEqual({
        synchronous: main('synchronous'),
        fullfsync: main('fullfsync'),
        checkpoint_fullfsync: main('checkpoint_fullfsync'),
      });
    } finally {
      await opened.close();
    }
  });

  it('stopped: the main connection goes back to its default, and close stops the worker', async () => {
    const opened = await openTestDb({ backgroundCheckpoint: true });
    try {
      const h = opened.handle as SqliteHandle;
      await h.checkpointer!.stop();
      expect(autocheckpoint(h)).toBe(100);
    } finally {
      await opened.close();
    }
    // Closing the database alone stops its worker: the checkpointer reports an expected stop.
    const again = await openTestDb({ backgroundCheckpoint: true });
    const stopped = (again.handle as SqliteHandle).checkpointer!.stopped;
    await again.close();
    await expect(stopped).resolves.toMatchObject({ unexpected: false });
  });

  it('a worker that cannot read the WAL stops, and the server goes back to its own checkpoints, saying so', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    // A page size the header does not have: the worker cannot tell the WAL's size, on any look.
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { pageSize: 512, pollMs: 20, unreadableMs: 200 },
    });
    try {
      const h = opened.handle as SqliteHandle;
      await expect(h.checkpointer!.stopped).resolves.toMatchObject({
        unexpected: true,
        err: expect.objectContaining({
          message: expect.stringMatching(/^the wal-index header has not been readable for \d+ ms$/),
        }),
      });
      expect(autocheckpoint(h)).toBe(100);
      await until(() =>
        lines.some((l) =>
          l.includes('background checkpointer stopped: automatic checkpoints are back on'),
        ),
      );
    } finally {
      await opened.close();
    }
  });

  it("the server's own worker waits 5 s for a header it cannot read before it stops (qa on #393)", async () => {
    // What the server starts, with no limit given: only the poll is faster, and a page size the
    // header does not have keeps every look unreadable. 5,000 is written here, not imported, so a
    // change to the server's limit fails this test.
    const startedAt = Date.now();
    const opened = await openTestDb({
      backgroundCheckpoint: true,
      checkpointerTuning: { pageSize: 512, pollMs: 20 },
    });
    // Beside it, one that waits 8 s: the first to stop is the server's own. Measured against it and
    // not the wall clock, which a busy host moves for both (#948).
    const longer = startBackgroundCheckpointer(join(opened.dataDir, 'opportun.db'), {
      pragmas: [],
      pageSize: 512,
      pollMs: 20,
      unreadableMs: 8_000,
      onStopped: () => undefined,
    });
    try {
      const h = opened.handle as SqliteHandle;
      const stop = await Promise.race([
        h.checkpointer!.stopped,
        longer.stopped.then(() => 'the longer one first'),
      ]);
      if (typeof stop === 'string') throw new Error(stop);
      const elapsed = Date.now() - startedAt;
      expect(stop).toMatchObject({ unexpected: true });
      expect(elapsed).toBeGreaterThanOrEqual(5_000);
      const ms = /has not been readable for (\d+) ms$/.exec((stop.err as Error).message);
      expect(Number(ms?.[1])).toBeGreaterThan(5_000);
    } finally {
      await longer.stop();
      await opened.close();
    }
  });

  it('a header unreadable for a while and then readable again: the worker goes on, and checkpoints', async () => {
    const checkpoints: CheckpointRecord[] = [];
    let stopped = false;
    const opened = await openTestDb();
    const h = opened.handle as SqliteHandle;
    try {
      h.sqlite.pragma('wal_autocheckpoint = 10000');
      const pageSize = Number(h.sqlite.pragma('page_size', { simple: true }));
      const shm = shmOf(opened.dataDir);
      await write(h, 1);
      const cp = startBackgroundCheckpointer(join(opened.dataDir, 'opportun.db'), {
        pragmas: [],
        pageSize,
        maxPages: 50,
        pollMs: 20,
        unreadableMs: 5_000,
        onStopped: () => (stopped = true),
        onCheckpoint: (c) => checkpoints.push(c),
      });
      try {
        await cp.ready;
        // Twice, each time for many looks at a header it cannot read: together longer than the limit,
        // so a readable look must start it again. Each is seconds short of the limit, and the
        // checkpoint between them shows that the look was made: a busy host can neither stretch one
        // past the limit nor miss the look (#948).
        for (let i = 0; i < 2; i++) {
          const restore = tearHeader(shm);
          expect(readWalIndex(shm, pageSize)).toBeUndefined();
          await new Promise((r) => setTimeout(r, 2_600));
          restore();
          expect(stopped).toBe(false);
          const before = checkpoints.length;
          await write(h, 100);
          await until(() => checkpoints.length > before || stopped);
          expect(stopped).toBe(false);
          expect(checkpoints[before]).toMatchObject({ reason: 'size' });
        }
      } finally {
        await cp.stop();
      }
    } finally {
      await opened.close();
    }
  });

  it('a header that stays unreadable past the limit: the worker stops, as unexpected, and says why', async () => {
    const checkpoints: CheckpointRecord[] = [];
    const opened = await openTestDb();
    const h = opened.handle as SqliteHandle;
    try {
      h.sqlite.pragma('wal_autocheckpoint = 10000');
      const pageSize = Number(h.sqlite.pragma('page_size', { simple: true }));
      const shm = shmOf(opened.dataDir);
      // More than maxPages waiting, so a worker that checkpointed on a guess would checkpoint here
      // (tl on #393).
      await write(h, 100);
      const cp = startBackgroundCheckpointer(join(opened.dataDir, 'opportun.db'), {
        pragmas: [],
        pageSize,
        maxPages: 50,
        // The first look comes a poll after ready, so the tear below lands before it: a second, for a
        // busy host (#948).
        pollMs: 1_000,
        unreadableMs: 300,
        onStopped: () => undefined,
        onCheckpoint: (c) => checkpoints.push(c),
      });
      // Torn only once the worker is ready: opening its connection rebuilds a torn header (seen
      // when the header was torn before the worker started).
      await cp.ready;
      const restore = tearHeader(shm);
      expect(readWalIndex(shm, pageSize)).toBeUndefined();
      const tornAt = Date.now();
      try {
        const stop = await cp.stopped;
        expect(Date.now() - tornAt).toBeGreaterThanOrEqual(300);
        expect(stop).toMatchObject({ unexpected: true });
        const message = (stop.err as Error).message;
        const ms = /^the wal-index header has not been readable for (\d+) ms$/.exec(message);
        expect(ms, message).not.toBeNull();
        expect(Number(ms![1])).toBeGreaterThan(300);
        // While it could not read, it did nothing else: no checkpoint from a guess.
        expect(checkpoints).toEqual([]);
      } finally {
        restore();
      }
    } finally {
      await opened.close();
    }
  });

  it('a worker whose own open fails is reported as an unexpected stop', async () => {
    const reports: { unexpected: boolean }[] = [];
    const cp = startBackgroundCheckpointer(join('/nonexistent-383', 'opportun.db'), {
      pragmas: [],
      pageSize: 4_096,
      onStopped: (r) => reports.push(r),
    });
    await expect(cp.stopped).resolves.toMatchObject({ unexpected: true });
    expect(reports).toEqual([expect.objectContaining({ unexpected: true })]);
  });

  it('a shutdown waits for the worker: close finishes, the main connection with it', () => {
    // The worker is unref'd, so it never keeps a process alive; while it stops, it must.
    const dir = mkdtempSync(join(tmpdir(), 'opportun-383-'));
    try {
      const child = fileURLToPath(new URL('./fixtures/checkpointerChild.ts', import.meta.url));
      const res = spawnSync(process.execPath, ['--import', 'tsx', child, dir], {
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(res.stdout).toBe('closed shut\n');
      expect(res.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
