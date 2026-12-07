import type { LivePlatform } from '../live';
import type { LiveSource, LiveSourceListener } from './source';

/** A deliberately local source: no sockets, credentials or platform ingress proof. */
export class ExampleLiveSource implements LiveSource {
  private listener: LiveSourceListener | null = null;
  constructor(readonly platform: LivePlatform) {}
  start(listener: LiveSourceListener): void { this.listener = listener; listener.state('connected'); }
  stop(): void { this.listener = null; }
  emit(input: { roomId: string; viewerId: string; eventId: string; name: string; text: string }): void {
    if (!this.listener) throw new Error('example source is stopped');
    const key = (value: string) => Buffer.from(value, 'utf8').toString('base64url');
    this.listener.event({
      kind: 'chat', platform: this.platform, origin: 'example',
      id: `example:${key(input.roomId)}:${key(input.eventId)}`,
      example: { roomId: input.roomId, viewerId: input.viewerId, eventId: input.eventId },
      user: { id: `example:${key(input.roomId)}:${key(input.viewerId)}`, name: input.name },
      text: input.text, ts: Date.now(),
    });
  }
}
