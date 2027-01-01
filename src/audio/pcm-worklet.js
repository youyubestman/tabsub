// AudioWorklet runs on the render thread. Keep filter state across render quanta.
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor({processorOptions: options = {}} = {}) {
    super();
    this.port.onmessage = e => { if (e.data?.stop) this.stopped = true; };
    this.meterOnly = options.meterOnly;
    this.rate = options.targetSampleRate || 16000;
    this.phase = 0;
    this.energy = this.count = this.cursor = this.index = 0;
    if (this.meterOnly) return;
    this.output = new Int16Array(options.chunkSamples || this.rate / 10);
    this.ring = new Float32Array(64);
    // Windowed sinc low-pass, evaluated only for output samples.
    const cutoff = 0.44 * Math.min(1, this.rate / sampleRate);
    this.taps = Float32Array.from({length:63}, (_, i) => {
      const x = Math.PI * (i - 31);
      const sinc = x ? Math.sin(2 * cutoff * x) / x : 2 * cutoff;
      return sinc * (0.54 - 0.46 * Math.cos(Math.PI * i / 31));
    });
    const gain = this.taps.reduce((a,b) => a+b, 0);
    this.taps = this.taps.map(v => v / gain);
  }

  process([channels]) {
    if (this.stopped) return false;
    const [left,right] = channels || [];
    if (!left) return true;
    for (let i = 0; i < left.length; i++) {
      const sample = right ? (left[i]+right[i])*0.5 : left[i];
      this.energy += sample * sample;
      this.count++;
      if (this.meterOnly) {
        if (this.count >= sampleRate / 10) {
          this.port.postMessage({rms:Math.sqrt(this.energy / this.count)});
          this.energy = this.count = 0;
        }
        continue;
      }
      this.cursor = (this.cursor + 1) & 63;
      this.ring[this.cursor] = sample;
      this.phase += this.rate;
      while (this.phase >= sampleRate) {
        this.phase -= sampleRate;
        let v = 0;
        for (let j = 0; j < this.taps.length; j++) v += this.taps[j] * this.ring[(this.cursor-j)&63];
        this.output[this.index++] = Math.max(-32768, Math.min(32767, v*32768));
        if (this.index === this.output.length) {
          const pcm16 = this.output.slice().buffer;
          this.port.postMessage({pcm16, rms:Math.sqrt(this.energy / Math.max(1,this.count))}, [pcm16]);
          this.index = this.energy = this.count = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
