// Wall-clock start times are shared across extension contexts. Durations use the
// monotonic clock so changing the system time cannot distort completed samples.
export class RequestTimer {
  constructor(publish) {
    this.publish = publish;
    this.pending = new Set();
    this.lastMs = null;
  }

  begin() {
    const ticket = {time: Date.now(), start: performance.now()};
    this.pending.add(ticket);
    this.emit();
    return success => {
      if (!this.pending.delete(ticket)) return;
      if (success) this.lastMs = Math.round(performance.now() - ticket.start);
      this.emit();
    };
  }

  emit() {
    this.publish({ms: this.lastMs, since: this.pending.values().next().value?.time ?? null});
  }

  reset() {
    this.pending.clear();
    this.lastMs = null;
    this.emit();
  }
}

// Approximate utterance onset using only audio chunks actually sent to the socket.
// This includes server buffering and recognition time, not just network transit.
export class FirstTextTimer {
  constructor(publish) {
    this.timer = new RequestTimer(publish);
  }

  sent(rms) {
    if (this.received || this.finish || !(rms >= 0.011)) return;
    this.finish = this.timer.begin();
    this.timeout = setTimeout(() => this.reset(), 15000);
  }

  result(item) {
    if (!item.original?.trim()) return;
    clearTimeout(this.timeout);
    this.finish?.(true);
    this.finish = null;
    this.received = !item.isFinal;
  }

  reset() {
    clearTimeout(this.timeout);
    this.finish = null;
    this.received = false;
    this.timer.reset();
  }
}
