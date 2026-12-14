class AirtypeCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(1024);
    this.used = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    let offset = 0;
    while (offset < channel.length) {
      const space = this.buf.length - this.used;
      const n = Math.min(space, channel.length - offset);
      this.buf.set(channel.subarray(offset, offset + n), this.used);
      this.used += n;
      offset += n;
      if (this.used === this.buf.length) {
        const copy = new Float32Array(this.buf);
        this.port.postMessage(copy, [copy.buffer]);
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor("airtype-capture", AirtypeCapture);
