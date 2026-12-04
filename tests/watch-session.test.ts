import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { WatchSession } from '../src/lib/watch';
import type { WatchState } from '../src/lib/playback';

const state = (revision = 1, hostEpoch = 1): WatchState => ({
  playback: { room_id: 'room', host_id: 'host', host_epoch: hostEpoch, video_epoch: 1,
    revision, video_id: 'M7lc1UVf-VE', video_title: 'Demo', playback_state: 'paused',
    position_seconds: 0, playback_rate: 1, updated_at: new Date().toISOString() },
  queue: [], server_now: new Date().toISOString(),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const response = (revision = 1, hostEpoch = 1) => ({ data: state(revision, hostEpoch), error: null });

describe('watch connection lifecycle and recovery', () => {
  let session: WatchSession, rpc: ReturnType<typeof vi.fn>, changed: ReturnType<typeof vi.fn>, failed: ReturnType<typeof vi.fn>;
  let prepare: ReturnType<typeof vi.fn>, removed: ReturnType<typeof vi.fn>;
  let status: (value: string) => void, event: (value: { new: WatchState['playback'] }) => void;
  beforeEach(() => {
    vi.useFakeTimers();
    rpc = vi.fn().mockResolvedValue(response()); changed = vi.fn(); failed = vi.fn(); prepare = vi.fn().mockResolvedValue(undefined); removed = vi.fn();
    const channel = { on: vi.fn((_kind, _filter, fn) => { event = fn; return channel; }), subscribe: vi.fn(fn => { status = fn; return channel; }) };
    const db = { channel: () => channel, rpc, removeChannel: removed } as unknown as SupabaseClient;
    session = new WatchSession(db, 'invite', 'room', changed, failed, { prepareRecovery: prepare });
  });
  afterEach(() => { session.close(); vi.useRealTimers(); });

  it('does not install a poll or publish results when closed during the initial read', async () => {
    const pending = deferred<ReturnType<typeof response>>(); rpc.mockReturnValueOnce(pending.promise);
    const starting = session.start(); await vi.advanceTimersByTimeAsync(0);
    expect(rpc).toHaveBeenCalledOnce(); session.close();
    pending.resolve(response()); await expect(starting).rejects.toThrow('closed');
    await vi.advanceTimersByTimeAsync(60000);
    expect(vi.getTimerCount()).toBe(0); expect(rpc).toHaveBeenCalledOnce(); expect(changed).not.toHaveBeenCalled(); expect(removed).toHaveBeenCalledOnce();
  });
  it('renews membership before reading playback, including concurrent recoveries', async () => {
    const pending = deferred<void>(); prepare.mockReturnValueOnce(pending.promise);
    const first = session.recover(), second = session.recover();
    expect(prepare).toHaveBeenCalledOnce(); expect(rpc).not.toHaveBeenCalled();
    pending.resolve(); await Promise.all([first, second]);
    expect(rpc).toHaveBeenCalledOnce();
  });
  it('does not issue a read after being closed during membership renewal', async () => {
    const pending = deferred<void>(); prepare.mockReturnValueOnce(pending.promise);
    const recovering = session.recover(); session.close(); pending.resolve();
    await expect(recovering).rejects.toThrow('closed'); expect(rpc).not.toHaveBeenCalled();
  });
  it('coalesces overlapping reads instead of multiplying RPCs', async () => {
    const pending = deferred<ReturnType<typeof response>>(); rpc.mockReturnValueOnce(pending.promise);
    const first = session.read(), second = session.read(); pending.resolve(response());
    await Promise.all([first, second]); expect(rpc).toHaveBeenCalledOnce(); expect(changed).toHaveBeenCalledOnce();
  });
  it('reconciles every 30 seconds on a healthy socket and every 5 seconds while disconnected', async () => {
    await session.start(); status('SUBSCRIBED'); await vi.advanceTimersByTimeAsync(0); rpc.mockClear();
    await vi.advanceTimersByTimeAsync(29000); expect(rpc).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000); expect(rpc).toHaveBeenCalledOnce();
    status('CHANNEL_ERROR'); rpc.mockClear();
    await vi.advanceTimersByTimeAsync(5000); expect(rpc).toHaveBeenCalledOnce();
  });
  it('recovers after an initial error and never creates duplicate timers on repeated start', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: new Error('offline') });
    await expect(session.start()).rejects.toThrow('offline'); await session.start();
    expect(vi.getTimerCount()).toBe(1); await vi.advanceTimersByTimeAsync(5000);
    expect(changed).toHaveBeenCalledOnce();
  });
  it('ignores late subscription callbacks and closes idempotently', async () => {
    await session.start(); session.close(); session.close(); rpc.mockClear();
    status('SUBSCRIBED'); event({ new: state(2).playback });
    await vi.advanceTimersByTimeAsync(60000);
    expect(rpc).not.toHaveBeenCalled(); expect(failed).not.toHaveBeenCalled(); expect(removed).toHaveBeenCalledOnce();
  });
  it('fetches a trailing snapshot if an event overtakes an in-flight read', async () => {
    await session.start();
    const pending = deferred<ReturnType<typeof response>>(); rpc.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response(3));
    event({ new: state(2).playback }); event({ new: state(3).playback });
    pending.resolve(response(2)); await vi.advanceTimersByTimeAsync(0);
    expect(session.state?.playback.revision).toBe(3);
    expect(rpc).toHaveBeenCalledTimes(3); // startup + old snapshot + one shared trailing read
  });
  it('rejects queued mutations after closing without issuing another RPC', async () => {
    await session.start(); const pending = deferred<ReturnType<typeof response>>(); rpc.mockReturnValueOnce(pending.promise);
    const first = session.action('pause'); const firstResult = expect(first).rejects.toThrow('closed');
    const second = session.action('seek'); const secondResult = expect(second).rejects.toThrow('closed');
    await vi.advanceTimersByTimeAsync(0); session.close(); pending.resolve(response(2));
    await Promise.all([firstResult, secondResult]); expect(rpc).toHaveBeenCalledTimes(2);
  });
  it('does not retry a stale host mutation after authority changes', async () => {
    await session.start();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'STALE_REVISION' } }).mockResolvedValueOnce(response(2, 2));
    await expect(session.action('seek')).rejects.toThrow('host changed');
    expect(rpc).toHaveBeenCalledTimes(3);
  });
});
