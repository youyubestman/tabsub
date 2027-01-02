// Each language pair / provider gets its own queue and cache.
export class TranslationScheduler {
  constructor(engine, limit = 2) {
    this.engine = engine;
    this.limit = limit;
    this.active = 0;
    this.queue = [];
    this.cache = new Map();
    this.lifecycle = new AbortController();
  }

  translate(text, options) {
    const signals = [this.lifecycle.signal, AbortSignal.timeout(20000)];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    return new Promise(resolve => {
      const previous = this.engine.contextFor?.(text,options);
      const task = {text, options:{...options, signal, previous}, resolve};
      this.queue.push(task);
      signal.addEventListener('abort', () => {
        const idx = this.queue.indexOf(task);
        if (idx >= 0) this.queue.splice(idx, 1);
        resolve('');
      }, {once:true});
      this.run();
    });
  }

  async run() {
    if (this.active >= this.limit || !this.queue.length) return;
    const {text, options, resolve} = this.queue.shift();
    this.active++;
    try {
      if (options.signal.aborted) return resolve('');
      const key = JSON.stringify([options.sourceLang, options.targetLang, options.isFinal, options.previous, text]);
      if (this.cache.has(key)) return resolve(this.cache.get(key));
      const value = await this.engine.translate(text, options);
      if (value && !options.signal.aborted) {
        this.cache.set(key, value);
        if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value);
        resolve(value);
      } else resolve('');
    } catch {
      resolve('');
    } finally {
      this.active--;
      this.run();
    }
  }

  destroy() {
    this.lifecycle.abort();
    this.engine.destroy?.();
    this.cache.clear();
  }
}
