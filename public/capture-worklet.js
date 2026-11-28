// AudioWorklet that forwards raw stereo PCM blocks to the main thread while recording.
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.port.onmessage = (e) => {
      if (e.data === 'start') this.recording = true;
      if (e.data === 'stop') this.recording = false;
    };
  }
  process(inputs) {
    const input = inputs[0];
    if (this.recording && input && input.length) {
      const l = input[0];
      const r = input[1] || input[0];
      this.port.postMessage([l.slice(), r.slice()]);
    }
    return true;
  }
}
registerProcessor('recorder', RecorderProcessor);
