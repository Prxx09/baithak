import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { newerPlayback, ServerClock, type Playback, type WatchState } from './playback';

interface WatchOptions {
  prepareRecovery?: () => Promise<void>;
  onTransport?: (state: 'live' | 'recovering') => void;
}

export class WatchSession {
  clock = new ServerClock();
  state: WatchState | null = null;
  private channel: RealtimeChannel | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private started = false;
  private subscribed = false;
  private pending: Promise<unknown> = Promise.resolve();
  private reading: Promise<WatchState> | null = null;
  private recovering: Promise<WatchState> | null = null;

  constructor(private db: SupabaseClient, private code: string, private roomId: string,
    private changed: (state: WatchState) => void, private failed: (message: string) => void,
    private options: WatchOptions = {}) {}

  private assertOpen() {
    if (this.stopped) throw new Error('The room connection is closed.');
  }
  private report(error: unknown) {
    if (!this.stopped) this.failed(error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error));
  }
  private accept(next: WatchState) {
    if (this.stopped || (this.state && next.playback.revision < this.state.playback.revision)) return;
    this.state = next;
    this.changed(next);
  }
  read(): Promise<WatchState> {
    if (this.stopped) return Promise.reject(new Error('The room connection is closed.'));
    if (this.reading) return this.reading;
    const request = (async () => {
      const sent = Date.now();
      const { data, error } = await this.db.rpc('baithak_watch', { p_code: this.code, p_action: 'read' });
      this.assertOpen();
      if (error) throw error;
      this.clock.observe(Date.parse(data.server_now), sent, Date.now());
      this.accept(data as WatchState);
      return data as WatchState;
    })();
    this.reading = request.finally(() => { this.reading = null; });
    return this.reading;
  }
  recover(): Promise<WatchState> {
    if (this.stopped) return Promise.reject(new Error('The room connection is closed.'));
    if (this.recovering) return this.recovering;
    const request = (async () => {
      await this.options.prepareRecovery?.();
      this.assertOpen();
      const snapshot = await this.read();
      this.options.onTransport?.(this.subscribed ? 'live' : 'recovering');
      return snapshot;
    })();
    this.recovering = request.finally(() => { this.recovering = null; });
    return this.recovering;
  }
  private schedulePoll() {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped) return;
    // Realtime is the fast path. A sparse reconciliation still catches missed
    // events; disconnected clients use the shorter recovery interval.
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.recover().catch(error => this.report(error)).finally(() => this.schedulePoll());
    }, this.subscribed ? 30000 : 5000);
  }
  async start() {
    this.assertOpen();
    if (this.started) return;
    this.started = true;
    this.channel = this.db.channel(`watch:${this.roomId}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'baithak_playback', filter: `room_id=eq.${this.roomId}` }, event => {
        if (this.stopped) return;
        const playback = event.new as Playback;
        if (!newerPlayback(this.state?.playback || null, playback)) return;
        this.accept({ playback, queue: this.state?.queue || [], server_now: new Date(this.clock.now()).toISOString() });
        // If a newer event arrives during a read, reconcile again rather than
        // keeping the queue from an older, coalesced snapshot indefinitely.
        void this.read().then(snapshot => {
          if (!this.stopped && this.state && snapshot.playback.revision < this.state.playback.revision) return this.read();
        }).catch(error => this.report(error));
      }).subscribe(status => {
        if (this.stopped) return;
        this.subscribed = status === 'SUBSCRIBED';
        this.options.onTransport?.(this.subscribed ? 'live' : 'recovering');
        if (this.subscribed) void this.recover().catch(error => this.report(error));
        this.schedulePoll();
      });
    try { await this.recover(); }
    finally { this.schedulePoll(); }
  }
  action(action: string, payload: Record<string, unknown> = {}) {
    const request = this.pending.catch(() => {}).then(async () => {
      this.assertOpen();
      if (!this.state) await this.recover();
      this.assertOpen();
      const epoch = this.state!.playback.host_epoch;
      for (let attempt = 0; attempt < 2; attempt++) {
        this.assertOpen();
        const sent = Date.now(), state = this.state!.playback;
        const { data, error } = await this.db.rpc('baithak_watch', {
          p_code: this.code, p_action: action, p_payload: payload, p_revision: state.revision, p_epoch: epoch,
        });
        this.assertOpen();
        if (error) {
          if (error.message.includes('STALE_REVISION') && attempt === 0) {
            await this.read();
            if (this.state!.playback.host_epoch !== epoch) throw new Error('The host changed. Follow the new host.');
            continue;
          }
          throw error;
        }
        this.clock.observe(Date.parse(data.server_now), sent, Date.now());
        this.accept(data as WatchState);
        return data as WatchState;
      }
      throw new Error('Playback changed. Please try again.');
    });
    this.pending = request;
    return request;
  }
  close() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.channel) void this.db.removeChannel(this.channel);
    this.channel = null;
  }
}
