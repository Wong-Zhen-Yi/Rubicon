import { silentMeterFrame, type MeterFrame } from '../shared/decibels';

let context: AudioContext | undefined;
let mix: GainNode | undefined;
let meter: AudioWorkletNode | undefined;
let meterFrame = silentMeterFrame();
let meterAvailable = true;
const nodes = new WeakMap<
  HTMLMediaElement,
  { source: MediaElementAudioSourceNode; gain: GainNode; panner?: StereoPannerNode }
>();
function audioContext() {
  if (typeof AudioContext === 'undefined') return;
  if (!context) {
    context = new AudioContext();
    mix = context.createGain();
    mix.channelCount = 2;
    mix.channelCountMode = 'explicit';
    mix.connect(context.destination);
    const audio = context;
    const bus = mix;
    if (!audio.audioWorklet) {
      meterAvailable = false;
      return context;
    }
    void audio.audioWorklet
      .addModule('/audio-meter-worklet.js')
      .then(() => {
        meter = new AudioWorkletNode(audio, 'timeline-meter', {
          channelCount: 2,
          channelCountMode: 'explicit',
          outputChannelCount: [2],
        });
        meter.port.onmessage = (event: MessageEvent<MeterFrame>) => {
          meterFrame = event.data;
        };
        meter.onprocessorerror = () => {
          meterAvailable = false;
        };
        bus.connect(meter);
        meter.connect(audio.destination);
      })
      .catch(() => {
        meterAvailable = false;
      });
  }
  return context;
}
export function resumeAudio() {
  const audio = audioContext();
  if (audio?.state === 'suspended') void audio.resume().catch(() => {});
}
export function setMediaVolume(element: HTMLMediaElement, volume: number, pan = 0) {
  const audio = audioContext();
  if (!audio) {
    element.volume = Math.min(1, volume);
    return;
  }
  let node = nodes.get(element);
  if (!node) {
    const source = audio.createMediaElementSource(element),
      gain = audio.createGain(),
      panner = typeof audio.createStereoPanner === 'function' ? audio.createStereoPanner() : undefined;
    source.connect(gain);
    if (panner) {
      gain.connect(panner);
      panner.connect(mix!);
    } else {
      gain.connect(mix!);
    }
    node = { source, gain, panner };
    nodes.set(element, node);
  }
  element.volume = 1;
  node.gain.gain.setTargetAtTime(volume, audio.currentTime, 0.005);
  if (node.panner) node.panner.pan.setTargetAtTime(Math.max(-1, Math.min(1, pan)), audio.currentTime, 0.005);
}

export function readAudioMeter() {
  return { ...meterFrame, available: meterAvailable && typeof AudioContext !== 'undefined' };
}

export function resetAudioMeter() {
  meterFrame = silentMeterFrame();
  meter?.port.postMessage('reset');
}
