// Measure every render block so short peaks are retained even between screen updates.
// This branch outputs silence; the mix reaches the speakers through its existing connection.
class TimelineMeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.reset();
    this.port.onmessage = (event) => {
      if (event.data === 'reset') {
        this.reset();
        this.report();
      }
    };
  }

  reset() {
    this.frames = 0;
    this.peak = [0, 0];
    this.energy = [0, 0];
    this.maxPeak = [0, 0];
    this.clipped = [false, false];
  }

  report() {
    this.port.postMessage({
      channels: [0, 1].map((channel) => ({
        peak: this.peak[channel],
        rms: this.frames ? Math.sqrt(this.energy[channel] / this.frames) : 0,
        maxPeak: this.maxPeak[channel],
        clipped: this.clipped[channel],
      })),
    });
    this.frames = 0;
    this.peak = [0, 0];
    this.energy = [0, 0];
  }

  process(inputs) {
    const input = inputs[0];
    const length = input?.[0]?.length ?? 128;
    for (let channel = 0; channel < 2; channel++) {
      const samples = input?.[channel] ?? input?.[0];
      if (!samples) continue;
      for (const sample of samples) {
        const amplitude = Math.abs(sample);
        this.peak[channel] = Math.max(this.peak[channel], amplitude);
        this.energy[channel] += sample * sample;
      }
      this.maxPeak[channel] = Math.max(this.maxPeak[channel], this.peak[channel]);
      this.clipped[channel] ||= this.peak[channel] >= 1;
    }
    this.frames += length;
    if (this.frames >= sampleRate / 20) this.report();
    return true;
  }
}

registerProcessor('timeline-meter', TimelineMeterProcessor);
